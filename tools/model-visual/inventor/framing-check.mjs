// 只读宿主的独立回归，提交钩子不启动 Inventor。
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {sha256File} from '../library.mjs';
import {captureInventor} from './capture.mjs';
import {views} from './validate.mjs';

const staging = resolve('target/model-capture-staging/primary');
mkdirSync(staging, {recursive:true});
const part = (name, shots) => {
  const file = resolve('tests/fixtures', name + '.ipt');
  return {file, sha256:sha256File(file), shots};
};
const front = views.find(v => v.view === 'front');
const jobs = [
  part('imported-pmi'),
  part('axle-hub'),
  // 正视图右侧的弹簧外缘，保存的显示网格略微超出解析圆柱。
  part('window-spring', [{...front, view:'front-roi1', axis:'front', zoom:8,
    x:0.943603515625, y:0.447509765625, size:[1024,1024]}]),
];
const captured = [];
const failures = captureInventor(jobs, staging, null, (job, dir, dest, meta) => {
  captured.push(job.sha256);
  // 轮毂直径 22 mm，PreciseRangeBox 在两个方向上漏掉了圆周极值。
  if (job === jobs[1]) {
    for (const i of [0, 1]) {
      assert.ok(Math.abs(meta.bbox.min[i] + 11) < 0.001);
      assert.ok(Math.abs(meta.bbox.max[i] - 11) < 0.001);
    }
  }
});
assert.deepEqual(failures, []);
assert.deepEqual(captured, jobs.map(j => j.sha256));
