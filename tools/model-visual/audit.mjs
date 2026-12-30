//////////////////////////////////////////////////////////////////////////
//Desc:  从原生基准与回放无损截图独立核算所有三维模型的几何完整性、默认轴向、双核仲裁与逐视角差异，并生成并排证据图。
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {basename, join, resolve} from 'node:path';
import {PNG} from 'pngjs';
import {compareModelImages} from './compare.mjs';
import {DEFAULT_VIEWS, formatRule} from './formats.mjs';
import {defaultLibraryDir, loadAlternateReference, loadReference, sha256Bytes} from './library.mjs';
import {decideFrame, indexReviews, summarizeFrames} from './policy.mjs';

const REVIEWS_PATH = new URL('./reviews.jsonl', import.meta.url);

export function loadReviewsFile(path = REVIEWS_PATH) {
  if (!existsSync(path)) return new Map();
  const lines = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(line => JSON.parse(line));
  return indexReviews(lines);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  核对查看器加载模型后施加的根节点旋转四元数是否符合该格式规范的默认上方向（Y-up vs Z-up）。
export function checkDefaultUpOrientation(rule, summary) {
  if (!summary?.upVector || !rule.expectedUp) return null;
  const [qx, qy, qz, qw] = summary.upVector;
  // Y-up 格式根节点应为单位四元数 [0, 0, 0, 1]；Z-up 格式根节点应绕 +X 旋转 -90° [-√2/2, 0, 0, √2/2]
  const isIdentity = Math.abs(qx) < 1e-3 && Math.abs(qy) < 1e-3 && Math.abs(qz) < 1e-3 && Math.abs(Math.abs(qw) - 1) < 1e-3;
  const isZUpRot =
    Math.abs(qx + Math.SQRT1_2 * Math.sign(qw || 1)) < 1e-3 &&
    Math.abs(qy) < 1e-3 &&
    Math.abs(qz) < 1e-3 &&
    Math.abs(Math.abs(qw) - Math.SQRT1_2) < 1e-3;

  if (rule.expectedUp === 'Y' && !isIdentity) {
    return `默认上方向错误: .${rule.extension} 规范应为 Y-up，但查看器按 Z-up 旋转了模型 (${summary.upVector.map(n => n.toFixed(4)).join(',')})`;
  }
  if (rule.expectedUp === 'Z' && !isZUpRot) {
    return `默认上方向错误: .${rule.extension} 规范应为 Z-up，但查看器未将 Z 轴立为屏幕竖轴 (${summary.upVector.map(n => n.toFixed(4)).join(',')})`;
  }
  return null;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  生成左原生基准、中查看器实测、右差异高亮的三联并排无损对比图，供逐项人工复核。
export function writeComparisonStrip(nativePng, viewerPng, outPath) {
  const {width: w, height: h} = nativePng;
  const gap = 8;
  const strip = new PNG({width: w * 3 + gap * 2, height: h});
  const bg = [30, 41, 59];
  const blendBg = (img, idx) => {
    const a = img.data[idx + 3] / 255;
    return [
      Math.round(img.data[idx] * a + bg[0] * (1 - a)),
      Math.round(img.data[idx + 1] * a + bg[1] * (1 - a)),
      Math.round(img.data[idx + 2] * a + bg[2] * (1 - a)),
    ];
  };
  for (let i = 0; i < strip.data.length; i += 4) {
    strip.data[i] = 15;
    strip.data[i + 1] = 23;
    strip.data[i + 2] = 42;
    strip.data[i + 3] = 255;
  }

  const diffOffset = (w + gap) * 2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const si = (y * w + x) * 4;
      const [r1, g1, b1] = blendBg(nativePng, si);
      const [r2, g2, b2] = blendBg(viewerPng, si);

      const li = (y * strip.width + x) * 4;
      strip.data[li] = r1; strip.data[li + 1] = g1; strip.data[li + 2] = b1; strip.data[li + 3] = 255;

      const mi = (y * strip.width + w + gap + x) * 4;
      strip.data[mi] = r2; strip.data[mi + 1] = g2; strip.data[mi + 2] = b2; strip.data[mi + 3] = 255;

      const di = (y * strip.width + diffOffset + x) * 4;
      const delta = Math.max(Math.abs(r1 - r2), Math.abs(g1 - g2), Math.abs(b1 - b2));
      if (delta >= 36) {
        strip.data[di] = 255;
        strip.data[di + 1] = 64;
        strip.data[di + 2] = 96;
        strip.data[di + 3] = 255;
      } else {
        strip.data[di] = Math.round(r2 * 0.45);
        strip.data[di + 1] = Math.round(g2 * 0.45);
        strip.data[di + 2] = Math.round(b2 * 0.45);
        strip.data[di + 3] = 255;
      }
    }
  }
  mkdirSync(resolve(outPath, '..'), {recursive: true});
  writeFileSync(outPath, PNG.sync.write(strip));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  校验回放图像并使用当前参照软件的背景和坐标轴规则比对。
//Params: [IN] item 模型清单项
//        [IN] rule 当前格式的参照软件配置
//        [IN] refFrame 已读取的基准视角和图像数据
//        [IN] replayFrame 同视角回放记录
//        [IN] replayDir 回放目录
//        [IN] tierLabel 主基准或复核基准的目录名
//Result: 比对结果和两张解码图像
function compareSingleEngineFrame(item, rule, refFrame, replayFrame, replayDir, tierLabel, shot) {
  const {view, bytes, unlitBytes} = refFrame;
  const vDir = join(replayDir, 'viewer', tierLabel, item.sha256);
  const viewerBytes = readFileSync(join(vDir, `${view.view}.png`));
  if (sha256Bytes(viewerBytes) !== replayFrame.png) {
    throw new Error(`回放截图哈希与记录不符: ${item.sha256}/${view.view}`);
  }
  const nativePng = PNG.sync.read(bytes);
  const viewerPng = PNG.sync.read(viewerBytes);
  if (!view.planarEdgeOn && nativePng.data.equals(viewerPng.data)) {
    throw new Error(`原生截图与查看器截图字节完全相同，需排查截图来源: ${item.sha256}/${view.view}`);
  }

  let nativeUnlitImg = null;
  let viewerUnlitImg = null;
  if (unlitBytes && replayFrame.unlitPng) {
    const vUnlitBytes = readFileSync(join(vDir, `${view.view}.unlit.png`));
    if (sha256Bytes(vUnlitBytes) !== replayFrame.unlitPng) {
      throw new Error(`无光照回放截图哈希不符: ${item.sha256}/${view.view}`);
    }
    nativeUnlitImg = PNG.sync.read(unlitBytes);
    viewerUnlitImg = PNG.sync.read(vUnlitBytes);
  }

  const cmp = compareModelImages(nativePng, viewerPng, {
    engine: tierLabel === 'primary' ? rule.primary : rule.alternate,
    planarEdgeOn: Boolean(view.planarEdgeOn),
    isolatedExtra: shot?.zoom > 1 && shot.allowEmpty && shot.nativeInk === 0 && shot.viewerInk > 0,
    nativeUnlitImg,
    viewerUnlitImg,
  });
  return {cmp, nativePng, viewerPng};
}

export function auditModels(manifestItems, options = {}) {
  const libraryDir = resolve(options.libraryDir || defaultLibraryDir());
  const replayDir = resolve(options.replayDir || 'target/model-replay/latest');
  const resultsPath = join(replayDir, 'results.jsonl');
  if (!existsSync(resultsPath)) {
    throw new Error(`未找到回放结果文件: ${resultsPath}`);
  }

  const rowsById = new Map();
  for (const line of readFileSync(resultsPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
    const row = JSON.parse(line);
    rowsById.set(row.sha256, row);
  }

  const reviewIndex = options.reviewIndex || loadReviewsFile();
  const plan = new Map();
  const measuredFrames = [];
  const modelDiscrepancies = [];
  const batchIssues = [];

  for (const item of manifestItems) {
    const id = item.sha256;
    const rule = formatRule(item.file);
    let primaryRef;
    try {
      primaryRef = loadReference(item, libraryDir, options.plans?.get(item.sha256));
    } catch (err) {
      batchIssues.push({file: item.file, id, error: err.message});
      continue;
    }
    const altRef = loadAlternateReference(item, libraryDir);
    const views = primaryRef.frames.map(f => f.view.view);
    plan.set(id, views);

    const row = rowsById.get(id);
    if (!row || row.status !== 'ok' || !row.primary) {
      for (const v of views) {
        measuredFrames.push({
          id,
          file: item.file,
          view: v,
          status: row ? 'invalid' : 'missing',
          error: row?.error || '缺少查看器回放记录',
        });
      }
      modelDiscrepancies.push({
        id,
        file: item.file,
        kind: 'load-error',
        error: row?.error || '缺少查看器回放记录',
      });
      continue;
    }

    const summary = row.primary.summary;
    const modelLevelErrors = [];
    if (!summary || summary.vertexCount <= 0 || !(summary.triangleCount || summary.lineCount || summary.pointCount)) {
      modelLevelErrors.push('导入后缺少顶点或可显示的面、线、点');
    }
    if (summary?.warning) {
      modelLevelErrors.push(`解析告警: ${summary.warning}`);
    }
    const upErr = checkDefaultUpOrientation(rule, summary);
    if (upErr) {
      modelLevelErrors.push(upErr);
    }

    for (let i = 0; i < primaryRef.frames.length; i++) {
      const pRefFrame = primaryRef.frames[i];
      const viewName = pRefFrame.view.view;
      const pReplayFrame = row.primary.frames[i];

      try {
        const primaryCheck = compareSingleEngineFrame(
          item,
          rule,
          pRefFrame,
          pReplayFrame,
          replayDir,
          'primary',
          options.plans?.get(item.sha256)?.find(s => s.view === viewName),
        );

        let matchedEngine = primaryCheck.cmp.passed && modelLevelErrors.length === 0 ? primaryRef.engine : null;
        let altCheck = null;

        // 双基准仲裁（如 STEP/IGES 在 eDrawings 有差异时，核对同视角 FreeCAD 基准）
        if (!primaryCheck.cmp.passed && rule.alternate) {
          if (altRef && row.alternate?.frames?.[i]) {
            altCheck = compareSingleEngineFrame(
              item,
              rule,
              altRef.frames[i],
              row.alternate.frames[i],
              replayDir,
              'alternate',
            );
            if (altCheck.cmp.passed && modelLevelErrors.length === 0) {
              matchedEngine = altRef.engine;
            }
          }
        }

        if (matchedEngine) {
          measuredFrames.push({
            id,
            file: item.file,
            view: viewName,
            status: 'matched',
            engine: matchedEngine,
            metrics: primaryCheck.cmp.metrics,
          });
          continue;
        }

        const stripRel = join('diffs', `${basename(item.file)}_${id.slice(0, 8)}_${viewName}.png`);
        const stripFull = join(replayDir, stripRel);
        writeComparisonStrip(primaryCheck.nativePng, primaryCheck.viewerPng, stripFull);

        const findings = {...primaryCheck.cmp.findings};
        if (modelLevelErrors.length) {
          findings.modelIntegrity = modelLevelErrors;
        }
        const needAlternateCapture = !primaryCheck.cmp.passed && Boolean(rule.alternate) && !altRef;

        const evidence = {
          id,
          view: viewName,
          engine: primaryRef.engine,
          reference: primaryRef.digest,
          native: pRefFrame.view.png,
          alternateEngine: altRef?.engine ?? null,
          needAlternateCapture,
          findings,
          regions: primaryCheck.cmp.regions,
        };

        measuredFrames.push({
          id,
          file: item.file,
          view: viewName,
          status: 'pending',
          viewer: pReplayFrame.png,
          metrics: primaryCheck.cmp.metrics,
          diffStrip: stripFull,
          evidence,
        });

        modelDiscrepancies.push({
          id,
          file: item.file,
          view: viewName,
          engine: primaryRef.engine,
          needAlternateCapture,
          metrics: primaryCheck.cmp.metrics,
          findings,
          diffStrip: stripFull,
        });
      } catch (err) {
        measuredFrames.push({
          id,
          file: item.file,
          view: viewName,
          status: 'invalid',
          error: err.message,
          nativeInk: err.nativeInk,
        });
      }
    }
  }

  const decidedFrames = measuredFrames.map(f => decideFrame(f, reviewIndex));
  const summary = {
    models: manifestItems.length,
    ...summarizeFrames(plan, decidedFrames, batchIssues),
    discrepancyCount: modelDiscrepancies.length,
  };

  const report = {
    generatedAt: new Date().toISOString(),
    summary,
    batchIssues,
    discrepancies: modelDiscrepancies,
    frames: decidedFrames,
  };
  writeFileSync(join(replayDir, 'model-report.json'), JSON.stringify(report, null, 2), 'utf8');
  return report;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let manifestPath = 'target/model-selection/manifest.json';
  let libraryDir = defaultLibraryDir();
  let replayDir = 'target/model-replay/latest';

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--manifest' && args[i + 1]) manifestPath = args[++i];
    else if (args[i] === '--library' && args[i + 1]) libraryDir = args[++i];
    else if (args[i] === '--replay' && args[i + 1]) replayDir = args[++i];
  }

  const items = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const report = auditModels(items, {libraryDir, replayDir});
  console.log('Audit summary:', JSON.stringify(report.summary));
  if (report.discrepancies.length) {
    console.log(`Found ${report.discrepancies.length} view/model discrepancies:`);
    for (const d of report.discrepancies.slice(0, 25)) {
      console.log(` - [${d.view || 'load'}] ${d.file}: ${JSON.stringify(d.findings || d.error)}`);
    }
  }
}
