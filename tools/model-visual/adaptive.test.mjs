import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {formatRule, ENGINES} from './formats.mjs';
import {verifyInventorMesh} from './replay.mjs';
import {sha256Bytes} from './library.mjs';
import assert from 'node:assert/strict';
import {PNG} from 'pngjs';
import {hdPlan, localPlan} from './inventor/plan.mjs';
import {validateFrame, views} from './inventor/validate.mjs';

test('独立采集重复列出同一 IPT 时按各自的目录报告四视角错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swz-inventor-'));
  const file = join(dir, 'sample.ipt');
  const batch = join(dir, 'batch');
  const cli = fileURLToPath(new URL('./inventor/capture.mjs', import.meta.url));
  const run = (mode, ...args) => spawnSync(process.execPath, [cli, mode, batch, ...args], {encoding: 'utf8'});
  writeFileSync(file, 'fixture');
  const prepared = run('prepare', file, file);
  assert.equal(prepared.status, 0, prepared.stderr);
  writeFileSync(join(batch, 'host.json'), JSON.stringify({
    edition: 'kProductEditionInventorRO', Major: 31, Minor: 2, internalBuild: 312334000, build: 334,
  }));
  writeFileSync(join(batch, 'done.json'), JSON.stringify({build: 334}));
  for (const id of ['001', '002']) writeFileSync(join(batch, id, 'error.txt'), 'open ' + id);
  assert.equal(run('check').status, 1);
  const rows = JSON.parse(readFileSync(join(batch, 'results.json'), 'utf8'));
  assert.deepEqual(rows.map(r => [r.view, r.error]),
    ['001', '002'].flatMap(id => views.map(({view}) => [view, 'open ' + id])));
});

test('IPT 简单模型只采全局，复杂度、细小投影、轮廓偏差与告警可独立升级', () => {
  const plain = {triangleCount: 100};
  const clean = {metrics: {nativeInk: 10000, iou: 99}};
  assert.deepEqual(hdPlan(plain, [clean]), []);
  for (const [summary, frame] of [
    [{triangleCount: 20000}, clean], [{warning: '精度未确认'}, clean],
    [plain, {metrics: {nativeInk: 1000}}], [plain, {metrics: {iou: 85}}],
    [plain, {evidence: {regions: [1]}}],
  ]) {
    const shots = hdPlan(summary, [frame]);
    assert.deepEqual(shots.map(s => s.view), ['iso','front','right','top']);
    assert.ok(shots.every(s => s.size[0] === 2048 && s.zoom === 1));
  }
});

test('IPT 多尺度差异分组覆盖全部区块，局部放大不重复计入重叠区', () => {
  const frame = {view: 'front', evidence: {regions: [0,3,25,31,4095]}};
  const shots = localPlan(frame, {evidence: {regions: [0]}});
  assert.deepEqual(shots.map(s => s.zoom), [8,4,16]);
  assert.deepEqual(shots.map(s => s.regions), [3,2,1]);
  assert.equal(shots[2].x, 1-1/128);
  assert.equal(shots[2].y, 1-1/128);
});

test('IPT 局部窗口按右向和负上向移心，允许模型越出边界，拒绝旧全图或错误比例', () => {
  const bbox = {min: [-5,-5,-5], max: [5,5,5]};
  const shot = {...views[1], axis: 'front', view: 'front-roi1', x: .75, y: .25, zoom: 8, size: [1024,1024]};
  const center = [2.8,2.8,0];
  const unit = 11.2/8/1024;
  const actual = {width: 1.4, height: 1.4, perspective: false, target: center, eye: [2.8,2.8,20], up: shot.up};
  const frame = {...shot, center, unit, actual};
  const png = new PNG({width: 1024, height: 1024});
  png.data.fill(255);
  const bytes = PNG.sync.write(png);
  assert.equal(validateFrame(frame, bbox, bytes, shot), 1024*1024);
  for (const change of [{center: [0,0,0]}, {center: [2.8,-2.8,0]}, {unit: unit*8}, {size: [512,512]}])
    assert.throws(() => validateFrame({...frame,...change}, bbox, bytes, shot));
});

test('轮廓只在分区角落时，16 倍抽查仍包含真实细节', () => {
  const img = new PNG({width: 2048, height: 2048});
  img.data.fill(0);
  for (let y = 1; y <= 40; y++) for (let x = 1; x <= 40; x++)
    if ((x+y)%2) img.data[(y*2048+x)*4+3] = 255;
  const [shot] = localPlan({view: 'top'}, {}, img, img);
  assert.equal(shot.zoom, 16);
  assert.ok(shot.x*2048 < 100 && shot.y*2048 < 100);
});

test('IAM 和 IPN 与 IPT 共用 Inventor 毫米制 Y-up 正交采集规则', () => {
  for (const extension of ['iam', 'ipn']) {
    const rule = formatRule('model.' + extension.toUpperCase());
    assert.equal(rule.primary, ENGINES.INVENTOR);
    assert.deepEqual(rule, {...formatRule('part.ipt'), extension});
  }
});

test('Inventor 回放拒绝哈希失配、空网格和截断的二进制 STL', () => {
  const bytes = Buffer.alloc(134);
  bytes.writeUInt32LE(1, 80);
  const hash = sha256Bytes(bytes);
  verifyInventorMesh(bytes, hash);
  bytes[96] = 1;
  assert.throws(() => verifyInventorMesh(bytes, hash), /哈希/);
  for (const broken of [Buffer.alloc(84), bytes.subarray(0, 133)])
    assert.throws(() => verifyInventorMesh(broken, sha256Bytes(broken)), /三角面/);
});

test('装配回放页面关闭后，下一件使用新页面，原失败仍保留', async () => {
  const {replayBatch} = await import('./replay.mjs');
  let sessions = 0;
  const rows = await replayBatch([{file:'tower.iam', sha256:'1'.repeat(64)}, {file:'next.ipt', sha256:'2'.repeat(64)}], {
    outDir: 'target/replay-recovery-' + crypto.randomUUID(),
    openSession: async () => {
      const id = ++sessions;
      return {page: {id}, close: async () => {}};
    },
    replayItem: async (page, item) => {
      if (page.id === 1) throw new Error('page.evaluate: Target page, context or browser has been closed');
      return {primary: {summary: {triangleCount: 27}}};
    },
  });
  assert.match(rows[0].error, /Target page/);
  assert.equal(rows[1].status, 'ok');
  assert.equal(rows[1].primary.summary.triangleCount, 27);
});
