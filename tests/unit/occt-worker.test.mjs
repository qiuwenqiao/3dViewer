//////////////////////////////////////////////////////////////////////////
//Desc:  验证 OCCT 工作线程的分批网格合并和异常通知。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';

test('OCCT 解析异常通过工作线程返回一次失败通知', async () => {
  const messages = [];
  const context = {
    importScripts() {},
    occtimportjs: async () => ({withModelFile: (_, __, parse) => parse("test.igs"), ReadFile() { throw new Error('invalid subfigure'); }}),
    postMessage: message => messages.push(message),
  };
  runInNewContext(readFileSync(new URL('../../libs/occt/occt-import-js-worker.js', import.meta.url), 'utf8'), context);
  context.loadReader = async () => ({
    openKernelSource: () => ({close() {}}),
    iges: {
      PrepareIges: () => ({file: {}, strips: {buffer: new Map(), indices: [1]}}),
      ApplyIgesDirectory() {}, VisitIgesCurves() {}
    }
  });
  await context.onmessage({data: {format: 'iges'}});
  assert.equal(messages.length, 1);
  assert.equal(messages[0].success, false);
  assert.match(messages[0].error, /invalid subfigure/);
});

test('边界空节点不占面序号，细分批和普通批的每张面均有节点引用', async () => {
  const batches = [
    {success: true, meshes: ['前', '后'], root: {children: [{meshes: [0]}, {meshes: []}, {meshes: [1]}]}},
    {success: true, meshes: ['窄带'], root: {children: [{meshes: []}, {meshes: [0]}]}},
  ];
  const messages = [];
  const context = {
    importScripts() {},
    occtimportjs: async () => ({withModelFile: (_, __, parse) => parse("test.igs"), ReadFile: () => batches.shift()}),
    postMessage: message => messages.push(message),
  };
  runInNewContext(readFileSync(new URL('../../libs/occt/occt-import-js-worker.js', import.meta.url), 'utf8'), context);
  context.loadReader = async () => ({
    openKernelSource: () => ({close() {}}),
    iges: {
      PrepareIges: () => ({file: {}, strips: {buffer: new Map(), indices: [1]}}),
      ApplyIgesDirectory() {}, VisitIgesCurves() {}
    }
  });
  await context.onmessage({data: {format: 'iges'}});
  const [model] = messages;
  assert.deepEqual(model.root.children.flatMap(node => node.meshes.map(i => model.meshes[i])), ['前', '窄带', '后']);
});

test('OCCT 工作线程只在明确分配失败时提示内存不足，加载阶段也保留原始错误', async () => {
  const phoenix = await import('../../website/phoenix.js');
  for (const [reason, expected, loading] of [
    ['memory access out of bounds', 'memory access out of bounds', true],
    ['memory access out of bounds', 'memory access out of bounds', false],
    ['unreachable', 'unreachable', false],
    ['Cannot enlarge memory', '可用内存不足，无法打开此文件。', false],
    ['memory allocation of 4096 bytes failed', '可用内存不足，无法打开此文件。', false],
  ]) {
    const messages = [];
    const fail = () => { throw new WebAssembly.RuntimeError(reason); };
    const context = {
      importScripts() {},
      occtimportjs: async () => ({withModelFile: (_, __, parse) => parse('test.stp'), ReadFile: fail}),
      postMessage: message => messages.push(message),
    };
    runInNewContext(readFileSync(new URL('../../libs/occt/occt-import-js-worker.js', import.meta.url), 'utf8'), context);
    context.loadReader = loading ? fail : async () => ({
      ...phoenix, lastWasmMemoryBytes: () => 512 * 1024 ** 2,
      openKernelSource: () => ({close() {}}),
    });
    await context.onmessage({data: {format: 'step'}});
    assert.equal(messages.length, 1);
    assert.equal(messages[0].success, false);
    assert.equal(messages[0].error, expected);
  }
});
