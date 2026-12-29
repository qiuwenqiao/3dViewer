import * as inputs from './commit-inputs.mjs';
//////////////////////////////////////////////////////////////////////////
//Desc:  验证提交检查范围，以及跳过修饰符、空跑与异常测试统计的拦截。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {checkCounts, checkSldprtTests, checkSource, passedPlaywright, rustNames} from './commit-tests.mjs';
import {commitScope} from './commit-inputs.mjs';

test('只对纯文档提交免跑构建，代码混入或移出源码目录仍需按代码选测', () => {
  assert.equal(commitScope(['AGENTS.md', 'docs/外部 接口.md'], ['source/viewer.js']), 'docs');
  assert.equal(commitScope(['LICENSE.md', 'source/viewer.js'], []), 'staged');
  assert.equal(commitScope(['source/viewer.js', 'docs/viewer.md'], []), 'staged');
  assert.equal(commitScope(['tests/fixtures/data.md'], []), 'staged');
  assert.equal(commitScope([], []), 'staged');
});

test('未暂存的说明不阻止代码提交，编译和测试输入必须一致', () => {
  const staged = ['source/viewer.js'];
  assert.equal(commitScope(staged, ['AGENTS.md', 'docs/a.md']), 'staged');
  for (const path of ['tools/model-visual/inventor/capture.mjs','vendor/cadmpeg/container/Cargo.toml', 'tools/model-visual/compare.mjs',
    'tools/model-visual/inventor/new.test.mjs', 'tests/fixtures/a.step', 'libs/part/swz_solidworks_bg.wasm.gz']) {
    assert.throws(() => commitScope(staged, [path]), error => error.message.includes(path));
  }
});

test('checkSource 允许正常用例并拒绝跳过与独占修饰符', () => {
  checkSource('ok.test.mjs', 'import test from "node:test"; test("normal", () => { const s = "test.skip in string"; });');
  assert.throws(() => checkSource('bad1.test.mjs', 'test.skip("hidden", () => {});'), /未批准的测试修饰符 skip/);
  assert.throws(() => checkSource('bad2.test.mjs', 'test("opt", { skip: true }, () => {});'), /未批准的测试修饰符 skip/);
  assert.throws(() => checkSource('numeric.test.mjs', 'test("opt", { skip: 1 }, () => {});'), /未批准/);
  assert.throws(() => checkSource('bad3.test.mjs', 'xit("legacy", () => {});'), /未批准的测试修饰符 xit/);
});

test('rustNames 校验 libtest 输出行数与去重', () => {
  const names = rustNames('tests::a: test\ntests::b: test\n\n2 tests, 0 benchmarks\n');
  assert.deepEqual(names, ['tests::a', 'tests::b']);
  assert.throws(() => rustNames('tests::a: test\n\n2 tests, 0 benchmarks\n'), /清单不完整/);
});

test('passedPlaywright 拒绝空跑与跳过项', () => {
  assert.equal(passedPlaywright({stats: {expected: 1, skipped: 0, unexpected: 0, flaky: 0},
    suites: [{specs: [{tests: [{expectedStatus:'passed',results:[{status:'passed'}]}]}]}]}), 1);
  assert.throws(() => passedPlaywright({stats: {expected: 2, skipped: 1, unexpected: 0, flaky: 0}}), /未全部通过/);
  assert.throws(() => passedPlaywright({stats: {expected: 0, skipped: 0, unexpected: 0, flaky: 0}}), /未全部通过/);
});

test('SLDPRT 用例被同数量的其他测试替换时仍阻止提交', () => {
  const required = JSON.parse(readFileSync(new URL('./sldprt-tests.json', import.meta.url), 'utf8'));
  for (const runner of ['rust', 'playwright']) {
    const names = required[runner];
    const missing = names.at(-1);
    checkSldprtTests(runner, [...names, '新增用例']);
    assert.throws(
      () => checkSldprtTests(runner, [...names.slice(0, -1), '新增用例']),
      error => error.message.includes('缺少 SLDPRT') && error.message.includes(missing),
    );
  }
});

// 同一批改动按依赖并集运行，每个任务只执行一次。
test('移动组件、原生 STEP 和打包分别进入自己的检查', () => {
  for (const [path, job] of [['ios/NL3DViewer/Native/NL3DMetalView.m', 'ios'],
    ['android/NL3DViewer/Native/NativeBridge.cpp', 'android'], ['native/step/main.cpp', 'step'],
    ['crates/model3d-core/src/scene.rs', 'ffi'], ['tools/pack-dist.mjs', 'pack']]) {
    const plan = inputs.testPlan([path]);
    assert.ok(plan.jobs.includes(job), path);
    assert.deepEqual(plan.specs, []);
    assert.ok(!plan.jobs.includes('part'));
  }
});

test('格式、共享依赖和混合提交覆盖实际调用方', () => {
  const plan = inputs.testPlan(['source/engine/import/stepmesh.js', 'tools/kernels/ifc-reader.patch',
    'source/engine/import/ifcgeometry.js', 'tests/e2e/inventor.spec.mjs']);
  for (const suite of ['step', 'ifc', 'batch-ifc', 'range-model', 'inventor', 'kernel-input'])
    assert.ok(plan.specs.includes(suite), suite);
  assert.equal(plan.specs.filter(s => s === 'range-model').length, 1);
  assert.ok(!plan.specs.includes('sldprt'));
  assert.deepEqual(plan.kernels, ['ifc']);
  const shared = inputs.testPlan(['vendor/cadmpeg/container/src/compound.rs']);
  for (const job of ['ffi','part','container','codec-inventor','codec-sldprt']) assert.ok(shared.jobs.includes(job));
  for (const path of ['.githooks/commit-inputs.mjs','unknown.xyz']) assert.ok(inputs.testPlan([path]).full);
  assert.deepEqual(inputs.testPlan(['source/engine/threejs/threeconverter.js']).specs, ['*']);
});

test('相关未暂存输入被阻止，不相关的原生引擎不影响网页提交', () => {
  const staged = ['source/engine/viewer/camera.js'];
  assert.doesNotThrow(() => commitScope(staged, ['crates/model3d-core/src/scene.rs']));
  assert.throws(() => commitScope(['tools/model-visual/adaptive.test.mjs'],
    ['tools/model-visual/inventor/capture.mjs']), /capture.mjs/);
  assert.throws(() => commitScope(['native/step/main.cpp'], ['native/step/StepGeometry.hxx']), /StepGeometry/);
});

test('预期失败和缺失浏览器用例不得算通过，业务属性不误判', () => {
  assert.throws(() => checkSource('bad.spec.mjs','test.fail("broken", () => {});'), /fail/);
  checkSource('ok.test.mjs', 'const page = {skip: true}; assert.fail("error");');
  const stats = {expected: 1, skipped: 0, unexpected: 0, flaky: 0};
  const suites = [{file:'demo.spec.mjs',specs:[{title:'demo', tests:[{
    expectedStatus:'failed', results:[{status:'failed'}]}]}]}];
  assert.throws(() => passedPlaywright({stats,suites}), /未全部通过/);
  assert.throws(() => passedPlaywright({stats,suites:[]}), /未全部通过/);
});

test('其他文件新增用例不能抵消缺失，选测只校验本次文件', () => {
  const counts = new Map([['a',2],['b',1]]);
  assert.throws(() => checkCounts({a:1,b:2}, counts), /b 仅执行/);
  assert.throws(() => checkCounts({c:1}, counts), /c 仅执行/);
  checkCounts({a:1,b:2}, counts, ['a']);
});

test('新克隆得到可执行的 LF 钩子，npm 安装后会启用它', () => {
  const git = (...args) => execFileSync('git', args, {encoding:'utf8'}).trim();
  const hook = '.githooks/pre-commit';
  assert.match(git('ls-files','--stage','--',hook), /^100755 /);
  assert.equal(git('check-attr','--cached','eol','--',hook), hook + ': eol: lf');
  assert.match(readFileSync(hook,'utf8'), /^#!\/bin\/sh\n/);
  const {scripts} = JSON.parse(readFileSync('package.json','utf8'));
  assert.equal(scripts.prepare, 'node .githooks/install.mjs');
});
