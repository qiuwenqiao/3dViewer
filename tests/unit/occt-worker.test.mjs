//////////////////////////////////////////////////////////////////////////
//Desc:  验证 OCCT 工作线程在解析器异常时仍能明确结束请求。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

test('OCCT 解析异常通过工作线程返回一次失败通知', async () => {
  const messages = [];
  const context = {
    importScripts() {},
    occtimportjs: async () => ({ReadFile() { throw new Error('invalid subfigure'); }}),
    postMessage: message => messages.push(message),
  };
  runInNewContext(readFileSync(new URL('../../libs/occt/occt-import-js-worker.js', import.meta.url), 'utf8'), context);
  await context.onmessage({data: {format: 'iges'}});
  assert.equal(messages.length, 1);
  assert.equal(messages[0].success, false);
  assert.match(messages[0].error, /invalid subfigure/);
});
