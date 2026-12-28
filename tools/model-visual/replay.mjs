//////////////////////////////////////////////////////////////////////////
//Desc:  将查看器切换到与参照软件严格一致的正交相机，校验投影矩阵并采集着色与无光照截图。
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { IgesUnitScale } from '../../source/engine/import/iges.js';
import { startStaticServer } from '../dev-server.mjs';
import { BACKGROUND_RGB, formatRule, isEdrawingsEngine } from './formats.mjs';
import { defaultLibraryDir, loadAlternateReference, loadReference, sha256Bytes } from './library.mjs';

const CHROME_EXE = join(
  process.env.ProgramFiles ?? 'C:\\Program Files',
  'Google',
  'Chrome',
  'Application',
  'chrome.exe',
);

//////////////////////////////////////////////////////////////////////////
//Desc:  检查实际渲染后的世界坐标到物理像素投影矩阵，防止异步缩放或旋转篡改取景。
export function verifyProjection(view, actual, unitScale = 1, space = 'file') {
  const [w, h] = view.size;
  if (!actual || actual.size[0] !== w || actual.size[1] !== h || actual.pixelRatio !== 1) {
    throw new Error(`查看器画布尺寸或设备比例不符: ${JSON.stringify(actual)}`);
  }
  if (actual.rect[0] !== 0 || actual.rect[1] !== 0 || actual.rect[2] !== w || actual.rect[3] !== h) {
    throw new Error(`查看器画布未对齐左上角视口: ${JSON.stringify(actual.rect)}`);
  }

  // 对 IFC 这类查看器内部把模型平移到原点的格式，只校验轴向和像素单位比例，中心在回放时对齐包围盒中心
  const checkCenter = space === 'file';
  for (const [row, axis, sign, half] of [
    [actual.x, view.right, 1, w / 2],
    [actual.y, view.up, -1, h / 2],
  ]) {
    if (!Array.isArray(row) || row.length !== 4 || !row.every(Number.isFinite)) {
      throw new Error('投影矩阵包含非法数值');
    }
    if (space === 'file') {
      for (let i = 0; i < 3; i++) {
        const expectedSlope = sign * axis[i];
        const actualSlope = row[i] * view.unit;
        if (Math.abs(actualSlope - expectedSlope) > 2e-4) {
          throw new Error(
            `投影轴向与原生相机不一致 (${view.view}): axis[${i}]=${expectedSlope}, actual=${actualSlope}`,
          );
        }
      }
    } else {
      const slopeNorm = Math.hypot(row[0], row[1], row[2]) * view.unit;
      if (Math.abs(slopeNorm - 1.0) > 2e-3) {
        throw new Error(`投影比例与原生相机不一致 (${view.view}): norm=${slopeNorm}`);
      }
    }
    if (checkCenter) {
      const projectedCenter =
        view.center[0] * row[0] + view.center[1] * row[1] + view.center[2] * row[2] + row[3];
      if (Math.abs(projectedCenter - half) > 0.15) {
        throw new Error(
          `投影中心偏移超出 0.15px (${view.view}): actual=${projectedCenter}, expected=${half}`,
        );
      }
    }
  }
}

//////////////////////////////////////////////////////////////////////////
//Desc:  自动收集多文件网格格式（如 OBJ 的 .mtl 与贴图、glTF 的 .bin 与贴图）的同目录伴随资源。
export function companionAssets(mainFilePath) {
  const ext = extname(mainFilePath).toLowerCase();
  if (!['.obj', '.gltf', '.dae', '.fbx', '.3ds'].includes(ext)) return [];
  const dir = dirname(mainFilePath);
  const mainBase = basename(mainFilePath);
  const companions = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    if (!entry.isFile() || entry.name === mainBase) continue;
    const subExt = extname(entry.name).toLowerCase();
    if (['.mtl', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tga'].includes(subExt)) {
      companions.push({name: entry.name, path: join(dir, entry.name)});
    }
  }
  return companions;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  将原生相机的文件长度单位换算为查看器使用的毫米。
//Params: [IN] mainBytes 原始模型字节
//        [IN] rule 格式对应的单位规则
//        [IN] ref 当前主基准或复核基准
//Result: 一个相机长度单位对应的查看器单位数
export function detectCadUnitScaleToMm(mainBytes, rule, ref) {
  if (!isEdrawingsEngine(ref.engine)) {
    return rule.viewerUnitScale || 1;
  }
  if (rule.extension === 'igs' || rule.extension === 'iges') {
    return IgesUnitScale(mainBytes);
  }
  if (rule.extension === 'stp' || rule.extension === 'step') {
    // 同一文件的密度、换算基准和几何可以使用不同长度单位。只查几何上下文
    // 引用的单位，定义可能排在全部拓扑之后，不能只读文件头。
    const text = mainBytes.toString('latin1');
    // 无产品定义时 eDrawings 以首个几何表示取景。它引用的上下文可能晚于其他单位声明。
    let contextText = text;
    if (!/\bSHAPE_DEFINITION_REPRESENTATION\s*\(/i.test(text)) {
      const shape = /\b(?:MANIFOLD_SURFACE|ADVANCED_BREP|FACETED_BREP)_SHAPE_REPRESENTATION\s*\([^;]*,\s*(#\d+)\s*\)\s*;/i.exec(text);
      if (shape) {
        const record = new RegExp(shape[1] + '\\s*=\\s*\\([^;]+;').exec(text);
        if (record) contextText = record[0];
      }
    }
    const context = /GLOBAL_UNIT_ASSIGNED_CONTEXT\s*\(\s*\(([^)]+)\)/i.exec(contextText);
    if (context) {
      const assigned = new Set(context[1].match(/#\d+/g));
      for (const [, id, definition] of text.matchAll(/(#\d+)\s*=\s*\(([^;]+)\)\s*;/g)) {
        if (!assigned.has(id) || !/LENGTH_UNIT\s*\(/i.test(definition)) continue;
        const name = /CONVERSION_BASED_UNIT\s*\(\s*'([^']+)'/i.exec(definition)?.[1].toUpperCase();
        if (name === 'INCH') return 25.4;
        if (name === 'FOOT') return 304.8;
        if (name === 'METRE' || /SI_UNIT\s*\(\s*\$\s*,\s*\.METRE\.\s*\)/i.test(definition)) return 1000;
        if (name === 'CENTIMETRE' || /SI_UNIT\s*\(\s*\.CENTI\.\s*,\s*\.METRE\.\s*\)/i.test(definition)) return 10;
        break;
      }
    }
  }
  return rule.viewerUnitScale || 1;
}

function adaptViewForIfc(view, summary) {
  // IFC 原件为 Z-up: (x, y, z)_ifc -> web-ifc 转为 Y-up: (x, z, -y)_scene，且平移了原点
  const zToY = v => [v[0], v[2], -v[1]];
  return {
    ...view,
    center: summary.sceneBox ? summary.sceneBox.center : [0, 0, 0],
    up: zToY(view.up),
    right: zToY(view.right),
  };
}

export async function replayModel(page, origin, item, ref, outDir, tierLabel = 'primary') {
  const rule = formatRule(item.file);
  const mainBytes = readFileSync(item.file);
  const extras = companionAssets(item.file).map(c => ({
    name: c.name,
    b64: readFileSync(c.path).toString('base64'),
  }));

  await page.goto(`${origin}/3d/website/index.html`, {waitUntil: 'load'});
  await page.waitForFunction(() => Boolean(window.modelViewer && window.modelViewerTest));

  await page.evaluate(
    async ({mainName, mainB64, extraList}) => {
      const toBytes = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const file = new File([toBytes(mainB64)], mainName);
      const extraFiles = extraList.map(e => new File([toBytes(e.b64)], e.name));
      await window.modelViewer.openFile(file, mainName, {extraFiles});
    },
    {
      mainName: basename(item.file),
      mainB64: mainBytes.toString('base64'),
      extraList: extras,
    },
  );

  const summary = await page.evaluate(() => window.modelViewerTest.getModelSummary());
  const modelOutDir = join(outDir, 'viewer', tierLabel, item.sha256);
  mkdirSync(modelOutDir, {recursive: true});

  const cadUnitScale = detectCadUnitScaleToMm(mainBytes, rule, ref);
  const frames = [];
  for (const {view} of ref.frames) {
    const [width, height] = view.size;
    await page.setViewportSize({width, height});

    const isIfc = rule.space === 'ifc-z-to-y';
    const effectiveSpace = isIfc ? 'scene' : 'file';
    const targetView = isIfc ? adaptViewForIfc(view, summary) : view;
    let unitScale = cadUnitScale;
    // CadGltfImporter 对 OpenCASCADE 导出的米制 glTF/GLB 自动放大 1000 倍并标记 Unit.Millimeter (1)
    if ((rule.extension === 'glb' || rule.extension === 'gltf') && summary?.unit === 1) {
      unitScale = 1000;
    }

    const projection = await page.evaluate(
      spec => window.modelViewerTest.setOrthographicView(spec),
      {
        center: targetView.center,
        up: targetView.up,
        right: targetView.right,
        unit: targetView.unit,
        size: targetView.size,
        unitScale,
        space: effectiveSpace,
        background: [...BACKGROUND_RGB, 0],
        unlit: false,
      },
    );
    verifyProjection(targetView, projection, unitScale, effectiveSpace);

    // 宿主浮层会遮挡模型并被误判为额外几何。仅截图期间移除其像素，完整性检查仍读取 summary.warning。
    const screenshot = {
      type: 'png',
      omitBackground: true,
      clip: {x: 0, y: 0, width, height},
      style: '#part_warning { visibility: hidden !important; }',
    };
    const shadedBytes = await page.screenshot(screenshot);
    writeFileSync(join(modelOutDir, `${view.view}.png`), shadedBytes);

    let unlitHash = null;
    if (view.unlitPng) {
      await page.evaluate(
        spec => window.modelViewerTest.setOrthographicView(spec),
        {
          center: targetView.center,
          up: targetView.up,
          right: targetView.right,
          unit: targetView.unit,
          size: targetView.size,
          unitScale,
          space: effectiveSpace,
          background: [...BACKGROUND_RGB, 0],
          unlit: true,
        },
      );
      const unlitBytes = await page.screenshot(screenshot);
      writeFileSync(join(modelOutDir, `${view.view}.unlit.png`), unlitBytes);
      unlitHash = sha256Bytes(unlitBytes);
    }

    frames.push({
      view: view.view,
      projection,
      png: sha256Bytes(shadedBytes),
      unlitPng: unlitHash,
    });
  }

  return {
    reference: ref.digest,
    engine: ref.engine,
    summary,
    frames,
  };
}

export async function replayBatch(manifestItems, options = {}) {
  const libraryDir = resolve(options.libraryDir || defaultLibraryDir());
  const outDir = resolve(options.outDir || 'target/model-replay/latest');
  mkdirSync(outDir, {recursive: true});

  const {origin, close} = await startStaticServer(0);
  const browser = await chromium.launch({
    executablePath: CHROME_EXE,
    headless: true,
  });

  const results = [];
  try {
    const context = await browser.newContext({
      locale: 'zh-CN',
      deviceScaleFactor: 1,
      viewport: {width: 800, height: 800},
    });
    const page = await context.newPage();

    for (const item of manifestItems) {
      const row = {sha256: item.sha256, file: item.file, status: 'ok'};
      try {
        const primaryRef = loadReference(item, libraryDir);
        row.primary = await replayModel(page, origin, item, primaryRef, outDir, 'primary');
        const altRef = loadAlternateReference(item, libraryDir);
        if (altRef) {
          row.alternate = await replayModel(page, origin, item, altRef, outDir, 'alternate');
        }
        console.log(`[replay] OK ${item.sha256.slice(0, 12)} ${item.file}`);
      } catch (err) {
        row.status = 'error';
        row.error = err.message;
        console.error(`[replay] FAILED ${item.file}: ${err.message}`);
      }
      results.push(row);
    }
    await context.close();
  } finally {
    await browser.close();
    await close();
  }

  const jsonl = results.map(r => JSON.stringify(r)).join('\n') + '\n';
  writeFileSync(join(outDir, 'results.jsonl'), jsonl, 'utf8');
  return results;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let manifestPath = 'target/model-selection/manifest.json';
  let libraryDir = defaultLibraryDir();
  let outDir = 'target/model-replay/latest';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--manifest' && args[i + 1]) manifestPath = args[++i];
    else if (args[i] === '--library' && args[i + 1]) libraryDir = args[++i];
    else if (args[i] === '--out' && args[i + 1]) outDir = args[++i];
  }

  const items = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const results = await replayBatch(items, {libraryDir, outDir});
  const errors = results.filter(r => r.status !== 'ok');
  console.log(`Replay finished: total=${results.length}, failed=${errors.length}`);
  if (errors.length) process.exit(1);
}
