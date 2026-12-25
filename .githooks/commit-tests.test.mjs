//////////////////////////////////////////////////////////////////////////
//Desc:  验证提交测试门禁能够拦截跳过修饰符、空跑与异常测试统计。
import test from 'node:test';
import assert from 'node:assert/strict';
import {checkSource, passedPlaywright, rustNames} from './commit-tests.mjs';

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
