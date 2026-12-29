import {mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {PNG} from 'pngjs';
import {captureModels} from '../capture.mjs';
import {endInventorSession} from './capture.mjs';
import {replayBatch} from '../replay.mjs';
import {auditModels} from '../audit.mjs';
import {ENGINES, formatRule} from '../formats.mjs';
import {sha256File} from '../library.mjs';
import {writeAdaptivePage} from './report.mjs';
import {hdPlan, localPlan} from './plan.mjs';

const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2));
const png = path => PNG.sync.read(readFileSync(path));

export async function runAdaptive(items, base) {
  if (!items.length || items.some(i => formatRule(i.file).primary !== ENGINES.INVENTOR))
    throw new Error('三级采集清单只接受 IPT、IAM 或 IPN，且不能为空');
  mkdirSync(base, {recursive: true});
  const root = mkdtempSync(join(base, 'ipt-'));
  const sharedSession = process.env.SWZ_INVENTOR_SESSION;
  const inventorSession = sharedSession || mkdtempSync(join(root, 'session-'));
  console.log(root);
  const report = {root, engine: ENGINES.INVENTOR, verdict: 'blocked', levels: {}, failures: []};
  report.meshReplay = items.filter(i => /\.(iam|ipn)$/i.test(i.file)).map(i => i.file);
  const persist = () => save(join(root, 'adaptive-report.json'), report);
  async function stage(level, jobs, plans) {
    const dir = join(root, level);
    mkdirSync(dir);
    const libraryDir = join(dir, 'library');
    save(join(dir, 'plan.json'), jobs.map(j => ({...j, shots: plans?.get(j.sha256)})));
    const options = {libraryDir, outDir: dir, replayDir: dir, plans, force: true, inventorSession};
    const {failures} = captureModels(jobs, options);
    report.failures.push(...failures.map(f => ({level, ...f})));
    const valid = jobs.filter(j => !failures.some(f => f.sha256 === j.sha256));
    let rows = [];
    try {
      if (valid.length) rows = await replayBatch(valid, options);
    } catch (err) {
      rows = valid.map(j => ({...j, status: 'error', error: err.message}));
      writeFileSync(join(dir, 'results.jsonl'), rows.map(row => JSON.stringify(row)).join('\n'));
    }
    if (!valid.length) writeFileSync(join(dir, 'results.jsonl'), '');
    const result = auditModels(jobs, options);
    report.levels[level] = result.summary;
    for (const f of result.frames.filter(f => f.error))
      report.failures.push({level, file: f.file, engine: report.engine, view: f.view, error: f.error});
    for (const issue of result.batchIssues) report.failures.push({level, engine: report.engine, ...issue});
    persist();
    console.log(level, result.summary);
    return {rows, frames: result.frames, dir};
  }
  try {
    items = items.map(i => ({...i, sha256: i.sha256 || sha256File(i.file)}));
    if (new Set(items.map(i => i.sha256)).size !== items.length) throw new Error('清单中原件重复');
    const global = await stage('global', items);
    const hd = new Map();
    for (const row of global.rows) {
      if (row.status !== 'ok') continue;
      const shots = hdPlan(row.primary.summary, global.frames.filter(f => f.id === row.sha256));
      if (shots.length) hd.set(row.sha256, shots);
    }
    if (hd.size) {
      const high = await stage('hd', items.filter(j => hd.has(j.sha256)), hd);
      const local = new Map();
      for (const frame of high.frames) {
        if (!frame.metrics) continue;
        const {id, view} = frame;
        const original = global.frames.find(f => f.id === id && f.view === view);
        const read = folder => png(join(high.dir, folder, 'primary', id, view+'.png'));
        const shots = localPlan(frame, original, read('library'), read('viewer'));
        if (!local.has(id)) local.set(id, []);
        local.get(id).push(...shots);
      }
      if (local.size) await stage('local', items.filter(j => local.has(j.sha256)), local);
    }
    if (!report.meshReplay.length && !report.failures.length && Object.values(report.levels).every(s => s.verdict === 'passed'))
      report.verdict = 'passed';
  } catch (e) {
    report.failures.push({error: e.message});
    throw e;
  } finally {
    try {
      if (!sharedSession) endInventorSession(inventorSession);
    } catch (err) {
      report.failures.push({engine: report.engine, error: err.message});
      report.verdict = 'blocked';
    } finally {
      persist();
      writeAdaptivePage(report);
    }
  }
  return report;
}

if (import.meta.main) {
  const {values} = parseArgs({options: {
    manifest: {type: 'string', default: 'tools/model-visual/inventor/manifest.json'},
    out: {type: 'string', default: 'target/model-replay'},
  }});
  const report = await runAdaptive(JSON.parse(readFileSync(values.manifest, 'utf8')), resolve(values.out));
  console.log(report.verdict, report.root);
  if (report.verdict !== 'passed') process.exitCode = 1;
}
