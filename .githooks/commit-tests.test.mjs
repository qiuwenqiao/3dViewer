//////////////////////////////////////////////////////////////////////////
//Desc:  验证提交测试门禁能够拦截跳过修饰符、空跑与异常测试统计。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {checkSldprtTests, checkSource, passedPlaywright, rustNames} from './commit-tests.mjs';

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
