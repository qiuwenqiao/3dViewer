//////////////////////////////////////////////////////////////////////////
//Desc:  按文件格式调度权威参照软件，采集多视角正交无损基准并写入哈希回执。
import {execFileSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {captureInventor} from './inventor/capture.mjs';
import {captureWithF3d} from './capture-f3d.mjs';
import {DEFAULT_VIEWS, ENGINES, formatRule, FRAME_SIZE} from './formats.mjs';
import {defaultLibraryDir, loadReference, sha256File} from './library.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..', '..');

const CSC_EXE = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
const COMMON_FILES_DIR = 'C:\\Program Files\\Common Files';
const BLENDER_EXE =
  process.env.SWZ_BLENDER_EXE || 'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe';
export const FREECAD_CMD =
  process.env.SWZ_FREECAD_CMD ||
  join(process.env.LOCALAPPDATA || '', 'Programs', 'FreeCAD 26.3', 'bin', 'freecadcmd.exe');

//////////////////////////////////////////////////////////////////////////
//Desc:  按指定版本编译采集器，控件实际版本由采集回执再次确认。
//Result: 可执行文件的绝对路径，未找到组件或编译失败时抛出异常
export function ensureEdCaptureExe() {
  const edrawingsInterop = process.env.SWZ_EDRAWINGS_INTEROP ||
    join(COMMON_FILES_DIR, ENGINES.EDRAWINGS.replace(' ', ''), 'eDrawings.Interop.EModelViewControl.dll');
  if (!existsSync(edrawingsInterop)) {
    throw new Error(`未找到 eDrawings 组件: ${edrawingsInterop}`);
  }
  const binDir = join(root, 'target', 'model-tools');
  mkdirSync(binDir, {recursive: true});
  const dllDest = join(binDir, 'eDrawings.Interop.EModelViewControl.dll');
  const exeDest = join(binDir, 'EdCapture.exe');
  const srcPath = join(here, 'EdCapture.cs');
  const hashPath = join(binDir, 'EdCapture.sha256');
  const srcHash = `${sha256File(srcPath)}|${edrawingsInterop}`;
  if (existsSync(exeDest) && existsSync(hashPath) && readFileSync(hashPath, 'utf8').trim() === srcHash) {
    return exeDest;
  }
  copyFileSync(edrawingsInterop, dllDest);
  execFileSync(
    CSC_EXE,
    [
      '/nologo',
      '/platform:x64',
      '/optimize+',
      '/r:System.Windows.Forms.dll',
      '/r:System.Drawing.dll',
      `/r:${dllDest}`,
      `/out:${exeDest}`,
      srcPath,
    ],
    {stdio: 'inherit'},
  );
  writeFileSync(hashPath, srcHash, 'utf8');
  return exeDest;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  核实采集版本、原件与图片哈希后保存基准。
//Params: [IN] item 采集任务
//        [IN] workDir 采集器输出目录
//        [IN] destDir 基准库中对应原件的目录
function finalizeReferenceDir(item, workDir, destDir, verified) {
  const framesMeta = verified ?? JSON.parse(readFileSync(join(workDir, 'frames.json'), 'utf8'));
  // COM 可能指向其他年份的控件，不能仅凭互操作程序集名称认定新基准版本。
  if ([ENGINES.EDRAWINGS, ENGINES.INVENTOR].includes(item.engine) && framesMeta.engine !== item.engine) {
    throw new Error(`实际采集版本为 ${framesMeta.engine}，要求 ${item.engine}`);
  }
  const frames = framesMeta.frames.map(f => {
    const pngPath = join(workDir, `${f.view}.png`);
    const unlitPath = join(workDir, `${f.view}.unlit.png`);
    const entry = {
      view: f.view,
      size: f.size,
      center: f.center,
      up: f.up,
      right: f.right,
      normal: f.normal,
      unit: f.unit,
      planarEdgeOn: Boolean(f.planarEdgeOn),
      ...(item.engine === ENGINES.INVENTOR ? {actual: f.actual} : {}),
      png: sha256File(pngPath),
    };
    if (f.hasUnlit && existsSync(unlitPath)) {
      entry.unlitPng = sha256File(unlitPath);
    }
    return entry;
  });

  if (sha256File(item.file) !== item.sha256) {
    throw new Error(`采集过程中原文件发生变更: ${item.file}`);
  }

  mkdirSync(destDir, {recursive: true});
  for (const f of frames) {
    copyFileSync(join(workDir, `${f.view}.png`), join(destDir, `${f.view}.png`));
    if (f.unlitPng) {
      copyFileSync(join(workDir, `${f.view}.unlit.png`), join(destDir, `${f.view}.unlit.png`));
    }
  }
  const scene = {};
  if (['iam', 'ipn'].includes(item.ext)) {
    const mesh = join(workDir, 'scene.stl');
    if (existsSync(mesh) && !existsSync(join(workDir, 'mesh.error.txt'))) {
      scene.meshHash = sha256File(mesh);
      copyFileSync(mesh, join(destDir, 'scene.stl'));
    } else scene.meshError = readFileSync(join(workDir, 'mesh.error.txt'), 'utf8');
  }
  const reference = {
    ...scene,
    engine: framesMeta.engine,
    build: framesMeta.build || '',
    sha256: item.sha256,
    extension: formatRule(item.file).extension,
    readOnly: true,
    bbox: framesMeta.bbox || null,
    ...(item.engine === ENGINES.INVENTOR ? {host: framesMeta.host} : {}),
    captured: new Date().toISOString(),
    frames,
  };
  writeFileSync(join(destDir, 'reference.json'), JSON.stringify(reference, null, 2), 'utf8');
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按格式和基准层级采集原件。eDrawings 缓存年份不符时重新采集。
//Params: [IN] manifestItems 含文件路径及可选 SHA-256 的模型清单
//        [IN] options 基准库、视图尺寸、引擎筛选、备选基准和强制重采选项
//Result: 已复用的数量及逐项失败原因
export function captureModels(manifestItems, options = {}) {
  const libraryDir = resolve(options.libraryDir || defaultLibraryDir());
  const tier = options.alternate ? 'alternate' : 'primary';
  const size = options.size || FRAME_SIZE;
  const force = Boolean(options.force);
  const filterEngine = options.engine || null;

  const tmpRoot = join(root, 'target', 'model-capture-staging', tier);
  mkdirSync(tmpRoot, {recursive: true});

  const byEngine = new Map();
  const skipped = [];
  const failures = [];

  for (const item of manifestItems) {
    try {
      const actualHash = sha256File(item.file);
      if (item.sha256 && item.sha256 !== actualHash) {
        throw new Error(`清单 SHA-256 与磁盘原件不符: ${item.file}`);
      }
      const normalized = {...item, sha256: actualHash};
      const rule = formatRule(normalized.file);
      const engine = options.alternate ? rule.alternate : rule.primary;
      if (!engine) continue;
      if (filterEngine && engine !== filterEngine) continue;

      const destDir = join(libraryDir, tier, normalized.sha256);
      const recordPath = join(destDir, 'reference.json');
      const shots = options.plans?.get(actualHash);
      if (!shots && !force && engine === ENGINES.INVENTOR && existsSync(recordPath)) {
        try {
          loadReference(normalized, libraryDir);
          skipped.push(actualHash);
          continue;
        } catch { /* 无效的缓存必须重新采集 */ }
      }
      if (!force && engine !== ENGINES.INVENTOR && existsSync(recordPath) &&
          (engine !== ENGINES.EDRAWINGS || JSON.parse(readFileSync(recordPath, 'utf8')).engine === engine)) {
        skipped.push(normalized.sha256);
        continue;
      }

      const job = {
        ...normalized, shots,
        ext: rule.extension,
        expectedUp: rule.expectedUp,
        engine,
        size,
        outDir: join(tmpRoot, normalized.sha256),
        destDir,
      };
      if (!byEngine.has(engine)) byEngine.set(engine, []);
      byEngine.get(engine).push(job);
    } catch (err) {
      if (/\.(ipt|iam|ipn)$/i.test(item.file)) {
        for (const view of options.plans?.get(item.sha256)?.map(s => s.view) ?? DEFAULT_VIEWS)
          failures.push({file: item.file, sha256: item.sha256, engine: ENGINES.INVENTOR, view, error: err.message});
      } else {
        failures.push({file: item.file, sha256: item.sha256, engine: 'router', error: err.message});
      }
    }
  }

  const iptJobs = byEngine.get(ENGINES.INVENTOR);
  if (iptJobs) {
    failures.push(...captureInventor(iptJobs, tmpRoot, options.inventorBatch, finalizeReferenceDir, options.inventorSession));
  }

  // 1. eDrawings 2027（每个模型在独立非输入桌面采集，绝不干扰前台）
    const edJobs = byEngine.get(ENGINES.EDRAWINGS) || [];
    if (edJobs.length) {
      const edExe = ensureEdCaptureExe();
      for (const job of edJobs) {
        try {
          execFileSync(edExe, [job.file, job.outDir, String(size[0]), String(size[1])], {
            stdio: ['ignore', 'pipe', 'pipe'],
            timeout: 150_000,
          });
          finalizeReferenceDir(job, job.outDir, job.destDir);
          console.log(`[${ENGINES.EDRAWINGS}] OK ${job.sha256.slice(0, 12)} ${job.file}`);
        } catch (err) {
          const errTxt = existsSync(join(job.outDir, 'error.txt'))
            ? readFileSync(join(job.outDir, 'error.txt'), 'utf8')
            : err.stderr?.toString('utf8') || err.message;
          failures.push({file: job.file, sha256: job.sha256, engine: ENGINES.EDRAWINGS, error: errTxt.trim()});
          console.error(`[${ENGINES.EDRAWINGS}] FAILED ${job.file}: ${errTxt.trim()}`);
        }
      }
    }

    // 2. Blender 4.2 LTS（单次无头进程批量采集）
    const blJobs = byEngine.get(ENGINES.BLENDER) || [];
    if (blJobs.length) {
      if (!existsSync(BLENDER_EXE)) {
        for (const job of blJobs) {
          failures.push({file: job.file, sha256: job.sha256, engine: ENGINES.BLENDER, error: `缺少 ${BLENDER_EXE}`});
        }
      } else {
        const jobsFile = join(tmpRoot, 'blender-jobs.json');
        writeFileSync(jobsFile, JSON.stringify(blJobs, null, 2), 'utf8');
        try {
          execFileSync(
            BLENDER_EXE,
            ['-b', '--factory-startup', '-P', join(here, 'capture-blender.py'), '--', jobsFile],
            {stdio: 'inherit', timeout: Math.max(180_000, blJobs.length * 45_000)},
          );
        } catch {
          // 单个文件失败由下方逐个检查 frames.json / error.txt 精确归因
        }
        for (const job of blJobs) {
          if (existsSync(join(job.outDir, 'frames.json'))) {
            finalizeReferenceDir(job, job.outDir, job.destDir);
            console.log(`[${ENGINES.BLENDER}] OK ${job.sha256.slice(0, 12)} ${job.file}`);
          } else {
            const msg = existsSync(join(job.outDir, 'error.txt'))
              ? readFileSync(join(job.outDir, 'error.txt'), 'utf8').trim()
              : 'Blender 未知采集失败';
            failures.push({file: job.file, sha256: job.sha256, engine: ENGINES.BLENDER, error: msg});
            console.error(`[${ENGINES.BLENDER}] FAILED ${job.file}: ${msg}`);
          }
        }
      }
    }

    // 3. FreeCAD 26.3（单次无头进程批量采集）
    const fcJobs = byEngine.get(ENGINES.FREECAD) || [];
    if (fcJobs.length) {
      if (!existsSync(FREECAD_CMD)) {
        for (const job of fcJobs) {
          failures.push({file: job.file, sha256: job.sha256, engine: ENGINES.FREECAD, error: `缺少 ${FREECAD_CMD}`});
        }
      } else {
        const jobsFile = join(tmpRoot, 'freecad-jobs.json');
        writeFileSync(jobsFile, JSON.stringify(fcJobs, null, 2), 'utf8');
        try {
          execFileSync(FREECAD_CMD, [join(here, 'capture-freecad.py'), jobsFile], {
            stdio: 'inherit',
            timeout: Math.max(180_000, fcJobs.length * 45_000),
          });
        } catch {
          // 逐项读取 error.txt
        }
        for (const job of fcJobs) {
          if (existsSync(join(job.outDir, 'frames.json'))) {
            finalizeReferenceDir(job, job.outDir, job.destDir);
            console.log(`[${ENGINES.FREECAD}] OK ${job.sha256.slice(0, 12)} ${job.file}`);
          } else {
            const msg = existsSync(join(job.outDir, 'error.txt'))
              ? readFileSync(join(job.outDir, 'error.txt'), 'utf8').trim()
              : 'FreeCAD 未知采集失败';
            failures.push({file: job.file, sha256: job.sha256, engine: ENGINES.FREECAD, error: msg});
            console.error(`[${ENGINES.FREECAD}] FAILED ${job.file}: ${msg}`);
          }
        }
      }
    }

    // 4. F3D 4.0（逐文件无头命令行采集）
    const f3dJobs = byEngine.get(ENGINES.F3D) || [];
    for (const job of f3dJobs) {
      try {
        captureWithF3d(job);
        finalizeReferenceDir(job, job.outDir, job.destDir);
        console.log(`[${ENGINES.F3D}] OK ${job.sha256.slice(0, 12)} ${job.file}`);
      } catch (err) {
        failures.push({file: job.file, sha256: job.sha256, engine: ENGINES.F3D, error: err.message});
        console.error(`[${ENGINES.F3D}] FAILED ${job.file}: ${err.message}`);
      }
    }

  return {skipped: skipped.length, failures};
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let manifestPath = 'target/model-selection/manifest.json';
  let libraryDir = defaultLibraryDir();
  let alternate = false;
  let force = false;
  let engine = null;
  let inventorBatch;
  let limit = 0;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--manifest' && args[i + 1]) manifestPath = args[++i];
    else if (args[i] === '--library' && args[i + 1]) libraryDir = args[++i];
    else if (args[i] === '--alternate') alternate = true;
    else if (args[i] === '--force') force = true;
    else if (args[i] === '--engine' && args[i + 1]) engine = args[++i];
    else if (args[i] === '--inventor-batch' && args[i + 1]) inventorBatch = args[++i];
    else if (args[i] === '--limit' && args[i + 1]) limit = Number(args[++i]);
  }

  let items = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (limit > 0) items = items.slice(0, limit);
  const {skipped, failures} = captureModels(items, {libraryDir, alternate, force, engine, inventorBatch});
  console.log(`Capture finished: total=${items.length}, skipped=${skipped}, failed=${failures.length}`);
  if (failures.length) {
    for (const failure of failures) console.error(JSON.stringify(failure));
    process.exit(1);
  }
}
