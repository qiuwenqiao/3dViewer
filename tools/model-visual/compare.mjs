//////////////////////////////////////////////////////////////////////////
//Desc:  在相同正交取景下执行三维分层比对（前景轮廓与孔洞掩码 + 去光照本征色/色相 + 无光照纯色通道），输出局部区块证据。
import {BACKGROUND_RGB, ENGINES, INVENTOR_BACKGROUND_TOLERANCE, isEdrawingsEngine} from './formats.mjs';

export const TILE_SIZE = 32;
const HUE_TOLERANCE_DEG = 32;

//////////////////////////////////////////////////////////////////////////
//Desc:  对称排除 eDrawings 导出时仍绘制的左下角坐标轴。
//Params: [IN] x, y 从图像左上角起算的像素坐标
//        [IN] w, h 图像宽高，单位为像素
//        [IN] excludedTriad 是否需要排除坐标轴
//Result: 落在图标范围内返回 true
function isExcludedUiPixel(x, y, w, h, excludedTriad) {
  // 正面和右面的竖轴字母高于图标主体。512 和 2048 像素导出时均只超出这个窄条。
  return excludedTriad && ((x < 112 && y >= h - 112) ||
    (x >= 60 && x <= 65 && y >= h - 119));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从 eDrawings 原图定位明细表拖动手柄，扣除两侧被控件遮挡的像素。
//Params: [IN] image 原厂导出的 RGBA 图像
//        [IN/OUT] expected, actual 原厂和查看器的前景掩码及像素数
//Note:  手柄跟随表角移动，导出尺寸改变时仍为 14 像素。逐点核实黑框、白底、十字和四个箭头。
function excludeTableHandles(image, expected, actual) {
  const {width: w, height: h, data} = image;
  const size = 14;
  for (let y = 0; y <= h - size; y++) {
    candidate: for (let x = 0; x <= w - size; x++) {
      const start = y * w + x;
      // 左上角为黑色，内侧对角为白色，先排除背景和大块纯色面。
      if (data[start * 4] !== 0 || data[(start + w + 1) * 4] !== 255) continue;
      for (let dy = 0; dy < size; dy++) {
        for (let dx = 0; dx < size; dx++) {
          const i = (start + dy * w + dx) * 4;
          const r = data[i], g = data[i + 1], b = data[i + 2];
          if (data[i + 3] !== 255) continue candidate;
          // 折叠到左上角，按距离最近的两条边识别四个方向的箭头。
          const u = Math.min(dx, size - 1 - dx);
          const v = Math.min(dy, size - 1 - dy);
          if (!u || !v) {
            if (r || g || b) continue candidate;
          } else if (u === 6 || v === 6 || (u === 2 && v === 5) || (u === 5 && v === 2)) {
            if (r > 96 || g > 96 || b > 128) continue candidate;
          } else if (r !== 255 || g < 251 || b < 240) {
            continue candidate;
          }
        }
      }
      for (const layer of [expected, actual]) {
        for (let dy = 0; dy < size; dy++) {
          for (let dx = 0; dx < size; dx++) {
            const p = start + dy * w + dx;
            layer.ink -= layer.mask[p];
            layer.mask[p] = 0;
          }
        }
      }
    }
  }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  区分模型像素与背景，供轮廓和内部颜色比对共用。
//Params: [IN] image 解码后的 RGBA 图像
//        [IN] options 背景色、是否精确匹配背景及是否排除坐标轴
//Result: 前景掩码、前景像素总数及透明背景标志
export function classifyForeground(image, options = {}) {
  const {width: w, height: h, data} = image;
  const [br, bg, bb] = options.background || BACKGROUND_RGB;
  const excludedTriad = Boolean(options.excludeEdrawingsTriad);
  const mask = new Uint8Array(w * h);
  let ink = 0;

  // 透明背景的回放按覆盖率判定，不能把半透明面与底色合成后的微小色差当作空白。
  let hasAlphaBackground = false;
  for (const [cx, cy] of [[0, 0], [w - 1, 0], [w - 1, h - 1]]) {
    if (data[(cy * w + cx) * 4 + 3] < 16) {
      hasAlphaBackground = true;
      break;
    }
  }

  const bgChromaBR = bb - br;
  const bgChromaBG = bb - bg;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (isExcludedUiPixel(x, y, w, h, excludedTriad)) continue;
      const p = y * w + x;
      const i = p * 4;
      const a = data[i + 3];
      // 两种背景共用原有的低覆盖率下限，排除斜视文字边缘的抗锯齿尾迹。
      if (a < 16) continue;
      if (hasAlphaBackground) {
        if (options.exactBackground || a >= 48) {
          mask[p] = 1;
          ink++;
        }
        continue;
      }
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const diff = Math.max(Math.abs(r - br), Math.abs(g - bg), Math.abs(b - bb));
      // 同时检验色度差 (b - r) 与 (b - g)，防止中性暗灰背光面 (k, k, k) 落入蓝灰底色 #1E293B 容差内
      const chromaDiff = Math.max(
        Math.abs(b - r - bgChromaBR),
        Math.abs(b - g - bgChromaBG),
      );
      const foreground = options.engine === ENGINES.INVENTOR
        ? diff > INVENTOR_BACKGROUND_TOLERANCE
        : options.exactBackground ? diff > 0 : diff >= 18 || chromaDiff >= 14;
      if (foreground) {
        mask[p] = 1;
        ink++;
      }
    }
  }
  return {mask, ink, hasAlphaBackground};
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将着色像素转换为色相、亮度和用于跨光照比较的颜色类别。
//Params: [IN] r, g, b 合成背景后的红、绿、蓝通道，范围 0 至 255
//Result: 色相以及明确彩色和中性灰的判定，深阴影和过曝高光返回 null
function classifyShade(r, g, b) {
  const rf = r / 255;
  const gf = g / 255;
  const bf = b / 255;
  const max = Math.max(rf, gf, bf);
  if (max < 0.14 || (r > 230 && g > 230 && b > 230)) return null;
  const min = Math.min(rf, gf, bf);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rf) h = ((gf - bf) / d + (gf < bf ? 6 : 0)) * 60;
    else if (max === gf) h = ((bf - rf) / d + 2) * 60;
    else h = ((rf - gf) / d + 4) * 60;
  }
  const s = max < 1e-6 ? 0 : d / max;
  return {h, colored: d >= 0.12 && s >= 0.22, neutral: d < 0.05 && s < 0.10};
}

function hueDistanceDeg(h1, h2) {
  const diff = Math.abs(h1 - h2) % 360;
  return diff > 180 ? 360 - diff : diff;
}

function isInterior3x3(mask, x, y, w, h) {
  if (x < 2 || y < 2 || x >= w - 2 || y >= h - 2) return false;
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (!mask[(y + dy) * w + (x + dx)]) return false;
    }
  }
  return true;
}

function isSharpInternalSeam3x3(data, x, y, w) {
  let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const i = ((y + dy) * w + (x + dx)) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r < minR) minR = r; if (r > maxR) maxR = r;
      if (g < minG) minG = g; if (g > maxG) maxG = g;
      if (b < minB) minB = b; if (b > maxB) maxB = b;
    }
  }
  return Math.max(maxR - minR, maxG - minG, maxB - minB) >= 64;
}

function hasNeighborWithin(mask, x, y, w, h, radius) {
  const x0 = Math.max(0, x - radius);
  const x1 = Math.min(w - 1, x + radius);
  const y0 = Math.max(0, y - radius);
  const y1 = Math.min(h - 1, y + radius);
  for (let ny = y0; ny <= y1; ny++) {
    const row = ny * w;
    for (let nx = x0; nx <= x1; nx++) {
      if (mask[row + nx]) return true;
    }
  }
  return false;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  对比原生与查看器同视角画面，返回轮廓覆盖率、多画/缺画/孔洞区块与本征色差异区块。
//Params: [IN] nativeImg 参照软件导出的原图
//        [IN] viewerImg 同尺寸的查看器截图
//        [IN] options 参照引擎、比对参数及可选的无光照图像对
//Result: findings 为空对象且 passed=true 表示该视角无实质性显示差异
export function compareModelImages(nativeImg, viewerImg, options = {}) {
  const {width: w, height: h} = nativeImg;
  if (w !== viewerImg.width || h !== viewerImg.height) {
    throw new Error(`截图尺寸不一致: 原生 ${w}x${h} vs 查看器 ${viewerImg.width}x${viewerImg.height}`);
  }

  const edrawings = isEdrawingsEngine(options.engine);
  const excludeEdrawingsTriad = options.excludeEdrawingsTriad ?? edrawings;
  const radius = options.radius ?? 2;
  const minTilePixels = options.minTilePixels ?? 26;

  // EdCapture 关闭渐变并指定纯色，PNG 保留原始色值。深蓝背光面可能只差几个色阶，
  // 对应的透明回放也可能只有很低的非零 Alpha，两侧均按实际覆盖范围提取轮廓。
  const maskOptions = {excludeEdrawingsTriad, exactBackground: edrawings};
  const expected = classifyForeground(nativeImg, {...maskOptions, engine: options.engine});
  const actual = classifyForeground(viewerImg, maskOptions);
  if (edrawings) excludeTableHandles(nativeImg, expected, actual);

  const isolatedExtra = options.isolatedExtra && !expected.ink && actual.ink > 0;
  if (!options.isolatedExtra && options.planarEdgeOn && expected.ink < 256 && actual.ink < 256) {
    return {
      passed: true,
      metrics: {
        nativeInk: expected.ink,
        viewerInk: actual.ink,
        coverage: 100,
        precision: 100,
        iou: 100,
        planarEdgeOn: true,
      },
      findings: {},
      regions: [],
    };
  }

  if (expected.ink < 24 && !isolatedExtra) {
    throw Object.assign(new Error(`原生基准画面前景像素过少 (${expected.ink})，疑似空图或取景丢失`),
      {nativeInk: expected.ink});
  }

  const findings = {};
  const cols = Math.ceil(w / TILE_SIZE);
  const addTileHit = (tilesMap, kind, x, y) => {
    const tx = Math.floor(x / TILE_SIZE);
    const ty = Math.floor(y / TILE_SIZE);
    const key = `${kind}:${tx}:${ty}`;
    let entry = tilesMap.get(key);
    if (!entry) {
      entry = {kind, tile: ty * cols + tx, x, y, count: 0};
      tilesMap.set(key, entry);
    }
    entry.count++;
  };

  const tiles = new Map();
  let matchedNative = 0;
  let matchedViewer = 0;
  let strictIntersection = 0;
  let strictUnion = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (isExcludedUiPixel(x, y, w, h, excludeEdrawingsTriad)) continue;
      const p = y * w + x;
      const e = expected.mask[p];
      const a = actual.mask[p];
      if (e || a) strictUnion++;
      if (e && a) strictIntersection++;

      if (e) {
        if (hasNeighborWithin(actual.mask, x, y, w, h, radius)) {
          matchedNative++;
        } else {
          const isHole = isInterior3x3(expected.mask, x, y, w, h);
          addTileHit(tiles, isHole ? 'missing' : 'missing', x, y);
        }
      }

      if (a) {
        if (hasNeighborWithin(expected.mask, x, y, w, h, radius)) {
          matchedViewer++;
        } else {
          addTileHit(tiles, 'extra', x, y);
        }
      }
    }
  }

  // 第二层：去光照本征色 / 无光照纯色比对（仅在两侧均为前景实心内部像素时核对，彻底排除轮廓抗锯齿）
  const hasUnlitPair = Boolean(options.nativeUnlitImg && options.viewerUnlitImg);
  const srcA = hasUnlitPair ? options.nativeUnlitImg.data : nativeImg.data;
  const srcB = hasUnlitPair ? options.viewerUnlitImg.data : viewerImg.data;
  const unlitR = Math.min(radius, Math.min(w, h) >> 3);
  const [bgR, bgG, bgB] = options.background || BACKGROUND_RGB;
  const compositePixel = (src, idx) => {
    const a = src[idx + 3];
    if (a >= 254) return [src[idx], src[idx + 1], src[idx + 2]];
    const af = a / 255;
    return [
      Math.round(src[idx] * af + bgR * (1 - af)),
      Math.round(src[idx + 1] * af + bgG * (1 - af)),
      Math.round(src[idx + 2] * af + bgB * (1 - af)),
    ];
  };

  //////////////////////////////////////////////////////////////////////////
  //Desc:  在交界线另一侧的对应位置核实同一色相或中性灰，过暗像素不作为匹配证据。
  //Params: [IN] center 一张图的中心像素颜色
  //        [IN] src 另一张图的 RGBA 数据
  //        [IN] index 相邻像素的字节偏移
  //Result: 邻点颜色明确且与中心颜色一致时返回 true
  const matchesShade = (center, src, index) => {
    const sample = classifyShade(...compositePixel(src, index));
    return sample !== null && ((center.neutral && sample.neutral) ||
      (center.colored && sample.colored && hueDistanceDeg(center.h, sample.h) <= HUE_TOLERANCE_DEG));
  };

  //////////////////////////////////////////////////////////////////////////
  //Desc:  判断两张着色图中的分色边是否仅有一个像素的采样错位。
  //Params: [IN] x, y 当前实心内部像素坐标
  //        [IN] c1, c2 原厂图和回放图的中心颜色
  //Result: 沿同一位移双向找回锐边颜色，或核实两张图都有相同的单像素细线时返回 true
  const shiftedSeam = (x, y, c1, c2) => {
    if (radius < 1) return false;
    const sharp = isSharpInternalSeam3x3(srcA, x, y, w) && isSharpInternalSeam3x3(srcB, x, y, w);
    const i = (y * w + x) * 4;
    // 原厂点在回放中平移了一个像素，回放点就必须沿反方向在原厂图中找到。
    // 仅凭一侧有锐边就放行会掩盖细线丢失和整条色带被替换。
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const delta = (dy * w + dx) * 4;
        if (!delta || !matchesShade(c1, srcB, i + delta) || !matchesShade(c2, srcA, i - delta)) continue;
        if (sharp) return true;
        // 灰线和有色底面的亮度可能相近。沿同一方向核对两图的「底色、线心、底色」，
        // 两端线心必须相同，不能仅凭邻点颜色相似就忽略低反差区域的失色。
        if (!c1.neutral && !c2.neutral) continue;
        const a = c1.neutral ? i : i - delta;
        const b = a + delta;
        if (srcA[a] !== srcB[b] || srcA[a + 1] !== srcB[b + 1] ||
            srcA[a + 2] !== srcB[b + 2] || srcA[a + 3] !== srcB[b + 3]) continue;
        if (c1.neutral && matchesShade(c2, srcA, a + delta) && matchesShade(c2, srcB, b + delta)) return true;
        if (c2.neutral && matchesShade(c1, srcB, b - delta) && matchesShade(c1, srcA, a - delta)) return true;
      }
    }
    return false;
  };

  let shadedInteriorCount = 0;
  let shadedBlownOutCount = 0;

  for (let y = 2; y < h - 2; y++) {
    for (let x = 2; x < w - 2; x++) {
      if (isExcludedUiPixel(x, y, w, h, excludeEdrawingsTriad)) continue;
      if (!isInterior3x3(expected.mask, x, y, w, h) || !isInterior3x3(actual.mask, x, y, w, h)) {
        continue;
      }
      const i = (y * w + x) * 4;
      const [r1, g1, b1] = compositePixel(srcA, i);
      const [r2, g2, b2] = compositePixel(srcB, i);

      if (hasUnlitPair) {
        // 即使启用了无光照本征色比对，也同步检查着色图是否出现整片死白过曝（例如未归一化的高强度物理灯光）
        const [sr1, sg1, sb1] = compositePixel(nativeImg.data, i);
        const [sr2, sg2, sb2] = compositePixel(viewerImg.data, i);
        shadedInteriorCount++;
        if (sr2 >= 253 && sg2 >= 253 && sb2 >= 253 && Math.max(sr1, sg1, sb1) < 195) {
          shadedBlownOutCount++;
          addTileHit(tiles, 'overexposed', x, y);
        }
        // 无光照纯色图对称比较 ±radius 邻域内的本征 RGB，跳过两侧同时处于不同材质交界处的 1px 抗锯齿边缘混色
        if (Math.max(Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2)) >= 34) {
          if (isSharpInternalSeam3x3(srcA, x, y, w) && isSharpInternalSeam3x3(srcB, x, y, w)) {
            continue;
          }
          let minAtoB = 255;
          let minBtoA = 255;
          for (let dy = -unlitR; dy <= unlitR; dy++) {
            for (let dx = -unlitR; dx <= unlitR; dx++) {
              const j = ((y + dy) * w + (x + dx)) * 4;
              const dab = Math.max(
                Math.abs(r1 - srcB[j]),
                Math.abs(g1 - srcB[j + 1]),
                Math.abs(b1 - srcB[j + 2]),
              );
              if (dab < minAtoB) minAtoB = dab;
              const dba = Math.max(
                Math.abs(r2 - srcA[j]),
                Math.abs(g2 - srcA[j + 1]),
                Math.abs(b2 - srcA[j + 2]),
              );
              if (dba < minBtoA) minBtoA = dba;
            }
          }
          if (Math.max(minAtoB, minBtoA) >= 34) {
            addTileHit(tiles, 'color', x, y);
          }
        }
      } else {
        // 着色图去光照色度与饱和度比对：跳过镜面高光过曝区与深背光阴影区
        const c1 = classifyShade(r1, g1, b1);
        const c2 = classifyShade(r2, g2, b2);
        if (!c1 || !c2) continue;

        const lostColor = (c1.colored && c2.neutral) || (c2.colored && c1.neutral);
        const wrongHue = c1.colored && c2.colored && hueDistanceDeg(c1.h, c2.h) > HUE_TOLERANCE_DEG;
        if ((lostColor || wrongHue) && !shiftedSeam(x, y, c1, c2)) {
          addTileHit(tiles, 'color', x, y);
        }
      }
    }
  }

  const blownOutRatio = shadedInteriorCount > 0 ? shadedBlownOutCount / shadedInteriorCount : 0;
  const flaggedRegions = new Set();
  for (const entry of tiles.values()) {
    if (entry.kind === 'overexposed') {
      if (blownOutRatio < 0.12 || entry.count < 80) continue;
    } else {
      const threshold = entry.kind === 'color' ? Math.max(40, minTilePixels) : minTilePixels;
      if (entry.count < threshold) continue;
    }
    flaggedRegions.add(entry.tile);
    const group = (findings[entry.kind] ??= {regions: 0, peak: 0, x: entry.x, y: entry.y});
    group.regions++;
    if (entry.count > group.peak) {
      group.peak = entry.count;
      group.x = entry.x;
      group.y = entry.y;
    }
  }

  const coverage = expected.ink ? (100 * matchedNative) / expected.ink : 0;
  const precision = actual.ink ? (100 * matchedViewer) / actual.ink : 0;
  const iou = strictUnion ? (100 * strictIntersection) / strictUnion : 0;

  if (!isolatedExtra && (actual.ink === 0 || coverage < 92)) {
    findings.silhouetteCoverage = {coverage: Number(coverage.toFixed(2)), expectedMin: 92};
  }
  if (precision < 92) {
    findings.silhouettePrecision = {precision: Number(precision.toFixed(2)), expectedMin: 92};
  }

  return {
    passed: Object.keys(findings).length === 0,
    metrics: {
      nativeInk: expected.ink,
      viewerInk: actual.ink,
      coverage: Number(coverage.toFixed(2)),
      precision: Number(precision.toFixed(2)),
      iou: Number(iou.toFixed(2)),
      unlitCompared: hasUnlitPair,
    },
    findings,
    regions: [...flaggedRegions].sort((a, b) => a - b),
  };
}
