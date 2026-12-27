//////////////////////////////////////////////////////////////////////////
//Desc:  验证提交检查范围，以及跳过修饰符、空跑与异常测试统计的拦截。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {checkSldprtTests, checkSource, passedPlaywright, rustNames} from './commit-tests.mjs';
import {commitScope} from './commit-inputs.mjs';

test('只对纯文档提交免跑构建，代码混入或移出源码目录仍需完整检查', () => {
  assert.equal(commitScope(['AGENTS.md', 'docs/外部 接口.md'], ['source/viewer.js']), 'docs');
  assert.equal(commitScope(['LICENSE.md', 'source/viewer.js'], []), 'full');
  assert.equal(commitScope(['source/viewer.js', 'docs/viewer.md'], []), 'full');
  assert.equal(commitScope(['tests/fixtures/data.md'], []), 'full');
  assert.equal(commitScope([], []), 'full');
});

test('未暂存的说明和独立采集工具不阻止代码提交，编译和测试输入必须一致', () => {
  const staged = ['source/viewer.js'];
  assert.equal(commitScope(staged, ['AGENTS.md', 'docs/a.md', 'tools/model-visual/inventor/capture.mjs']), 'full');
  for (const path of ['vendor/cadmpeg/container/Cargo.toml', 'tools/model-visual/compare.mjs',
    'tools/model-visual/inventor/new.test.mjs', 'tests/fixtures/a.step', 'libs/part/swz_solidworks_bg.wasm.gz']) {
    assert.throws(() => commitScope(staged, [path]), error => error.message.includes(path));
  }
});

test('checkSource 允许正常用例并拒绝跳过与独占修饰符', () => {
  checkSource('ok.test.mjs', 'import test from "node:test"; test("normal", () => { const s = "test.skip in string"; });');
  assert.throws(() => checkSource('bad1.test.mjs', 'test.skip("hidden", () => {});'), /未批准的测试修饰符 skip/);
  assert.throws(() => checkSource('bad2.test.mjs', 'test("opt", { skip: true }, () => {});'), /未批准的测试修饰符 skip/);
  assert.throws(() => checkSource('bad3.test.mjs', 'xit("legacy", () => {});'), /未批准的测试修饰符 xit/);
});

test('rustNames 校验 libtest 输出行数与去重', () => {
  const names = rustNames('tests::a: test\ntests::b: test\n\n2 tests, 0 benchmarks\n');
  assert.deepEqual(names, ['tests::a', 'tests::b']);
  assert.throws(() => rustNames('tests::a: test\n\n2 tests, 0 benchmarks\n'), /清单不完整/);
});

test('passedPlaywright 拒绝空跑与跳过项', () => {
  assert.equal(passedPlaywright({stats: {expected: 3, skipped: 0, unexpected: 0, flaky: 0}}), 3);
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
