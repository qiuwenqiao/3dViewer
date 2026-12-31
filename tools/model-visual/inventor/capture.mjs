import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {extname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BACKGROUND_RGB, ENGINES, FRAME_SIZE} from '../formats.mjs';
import {sha256File} from '../library.mjs';
import {validateHost, validateFrame, views} from './validate.mjs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2));
const script = fileURLToPath(new URL('./run.ps1', import.meta.url));

export function endInventorSession(directory) {
  if (!existsSync(join(directory, 'owner.json'))) return;
  execFileSync('pwsh', ['-NoProfile', '-File', script, '-EndSession'], {
    env: {...process.env, SWZ_INVENTOR_SESSION: directory}, stdio: 'inherit',
  });
}

// 独立命令创建新批次，自动采集使用 mkdtempSync 创建的空目录。
function prepare(root, files, jobs) {
  if (!files.length) throw new Error('缺少 IPT、IAM 或 IPN 文件');
  const items = files.map((path, i) => {
    const file = resolve(path);
    if (!['.ipt', '.iam', '.ipn'].includes(extname(file).toLowerCase())) throw new Error('仅接受 IPT、IAM 或 IPN 文件 ' + file);
    const outDir = join(root, String(i + 1).padStart(3, '0'));
    return {file, sha256: sha256File(file), outDir, shots: jobs?.[i].shots};
  });
  if (!jobs) mkdirSync(root);
  for (const item of items) mkdirSync(item.outDir);
  save(join(root, 'job.json'), {views, size: FRAME_SIZE, rgb: BACKGROUND_RGB, items});
}

function checkError(path) {
  if (existsSync(path)) throw new Error(readFileSync(path, 'utf8').trim());
}

function checkItem(item, host, shots = views) {
  const {file, sha256, outDir} = item;
  const results = [];
  checkError(join(outDir, 'error.txt'));
  if (sha256File(file) !== sha256) throw new Error('原件哈希不符');
  const complete = existsSync(join(outDir, 'frames.json'));
  const meta = read(join(outDir, complete ? 'frames.json' : 'partial.json'));
  if (meta.engine !== ENGINES.INVENTOR || meta.build !== host.build || meta.file !== file)
    throw new Error('采集器、构建号或原件路径不符');
  for (const shot of shots) {
    const {view} = shot;
    const row = {file, sha256, engine: meta.engine, view};
    try {
      checkError(join(outDir, view + '.error.txt'));
      const frames = meta.frames.filter(f => f.view === view);
      if (frames.length !== 1) throw new Error('视角缺失或重复');
      const path = join(outDir, view + '.png');
      row.pixels = validateFrame(frames[0], meta.bbox, readFileSync(path), shot);
      row.png = sha256File(path);
    } catch (err) {
      row.error = err.message;
      if (err.nativeInk !== undefined) row.nativeInk = err.nativeInk;
    }
    results.push(row);
  }
  if (shots.length >= 4 && !shots[0].zoom && !results.some(r => r.error) && new Set(results.map(r => r.png)).size === 1) {
    const span = meta.bbox.max.map((x, i) => x - meta.bbox.min[i]);
    if (Math.max(...span) - Math.min(...span) > Math.max(...span) * .01)
      throw new Error('非等边包围盒的四个视角 PNG 完全相同，请检查相机是否生效');
  }
  if ((!complete || meta.frames.length !== shots.length) && !results.some(r => r.error))
    throw new Error('视角回执不完整');
  return {meta: {...meta, host}, results};
}

function failed(item, error) {
  return (item.shots || views).map(({view}) => ({file: item.file, sha256: item.sha256,
    engine: ENGINES.INVENTOR, view, error: error.message}));
}

function check(root, jobs, finalize) {
  checkError(join(root, 'error.txt'));
  const host = read(join(root, 'host.json'));
  validateHost(host);
  if (read(join(root, 'done.json')).build !== host.build) throw new Error('批次未正常结束');
  const {items} = read(join(root, 'job.json'));
  // 独立检查逐目录读取。导入已有批次时允许顺序变化，每份回执只能匹配一次。
  const remaining = jobs ? [...items] : null;
  return (jobs || items).flatMap(job => {
    try {
      let item = job;
      if (remaining) {
        const index = remaining.findIndex(i => i.sha256 === job.sha256 && resolve(i.file) === resolve(job.file));
        if (index < 0) throw new Error('批次中没有匹配原件');
        [item] = remaining.splice(index, 1);
      }
      const {meta, results} = checkItem(item, host, job.shots);
      if (finalize && !results.some(r => r.error)) finalize(job, item.outDir, job.destDir, meta);
      return results;
    } catch (err) {
      return failed(job, err);
    }
  });
}

export function captureInventor(jobs, staging, batch, finalize, session) {
  const dir = mkdtempSync(join(staging, 'inventor-'));
  const root = batch ? resolve(batch) : dir;
  let rows;
  try {
    if (!batch) {
      prepare(root, jobs.map(j => j.file), jobs);
      execFileSync('pwsh', ['-NoProfile', '-File', script, '-Batch', root], {
        env: session ? {...process.env, SWZ_INVENTOR_SESSION: session} : process.env,
        stdio: ['ignore', 'inherit', 'pipe'], encoding: 'utf8',
      });
    }
    rows = check(root, jobs, finalize);
  } catch (err) {
    rows = jobs.flatMap(j => failed(j, err));
  }
  save(join(dir, 'results.json'), rows);
  console.log('[Inventor] ' + dir);
  return rows.filter(r => r.error);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, directory, ...files] = process.argv.slice(2);
  if (!directory || !['prepare', 'check'].includes(mode))
    throw new Error('用法: prepare 输出目录 IPT/IAM/IPN文件... 或 check 输出目录');
  const root = resolve(directory);
  if (mode === 'prepare') {
    prepare(root, files);
  } else {
    let rows;
    try { rows = check(root); }
    catch (err) { rows = read(join(root, 'job.json')).items.flatMap(i => failed(i, err)); }
    save(join(root, 'results.json'), rows);
    console.table(rows.map(({file, view, pixels, error}) => ({file, view, pixels, error})));
    if (rows.some(r => r.error)) process.exitCode = 1;
  }
}
