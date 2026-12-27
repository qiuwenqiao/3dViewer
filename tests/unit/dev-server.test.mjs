//////////////////////////////////////////////////////////////////////////
//Desc:  验证本地开发服务器的格式分类索引、SLDASM 识别与分页/搜索按需接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildSampleIndex, startStaticServer} from '../../tools/dev-server.mjs';
import {formatRule, supportedExtensions} from '../../tools/model-visual/formats.mjs';

test('STL 编码别名使用相同的基准软件、Z 轴朝向和模型比例', () => {
  for (const ext of ['stla', 'stlb']) {
    assert.ok(supportedExtensions().includes(ext));
    assert.deepEqual(formatRule('sample.' + ext.toUpperCase()), {...formatRule('sample.stl'), extension: ext});
  }
});

test('buildSampleIndex 包含 sldasm 并按格式聚合且合并同族扩展名', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swz-dev-index-'));
  try {
    mkdirSync(join(dir, 'cad'), {recursive: true});
    writeFileSync(join(dir, 'cad', 'a.SLDASM'), Buffer.from('asm'));
    writeFileSync(join(dir, 'cad', 'b.sldprt'), Buffer.from('prt'));
    writeFileSync(join(dir, 'cad', 'c.stp'), Buffer.from('stp'));
    writeFileSync(join(dir, 'cad', 'd.step'), Buffer.from('step'));
    writeFileSync(join(dir, 'cad', 'ignore.txt'), Buffer.from('txt'));

    writeFileSync(join(dir, 'cad', 'a.STLA'), Buffer.from('solid A'));
    writeFileSync(join(dir, 'cad', 'b.stlb'), Buffer.alloc(84));
    const idx = buildSampleIndex(dir);
    assert.equal(idx.total, 6);
    const byId = new Map(idx.formats.map(f => [f.id, f]));
    assert.equal(byId.get('sldasm')?.count, 1);
    assert.equal(byId.get('sldprt')?.count, 1);
    assert.equal(byId.get('step')?.count, 2);
    assert.equal(byId.get('stl')?.count, 2);
    assert.equal(idx.byPath.get('cad/a.SLDASM')?.format, 'sldasm');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('dev-server 提供 /api/sample-formats 与按格式分页、搜索和路径查询的 /api/samples', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'swz-dev-http-'));
  const prev = process.env.SWZ_SAMPLES_DIR;
  process.env.SWZ_SAMPLES_DIR = dir;
  let srv;
  try {
    mkdirSync(join(dir, 'asm'), {recursive: true});
    writeFileSync(join(dir, 'asm', 'grip_1.SLDASM'), Buffer.from('asm1'));
    writeFileSync(join(dir, 'asm', 'grip_2.SLDASM'), Buffer.from('asm2'));
    writeFileSync(join(dir, 'asm', 'grip_3.SLDASM'), Buffer.from('asm3'));
    writeFileSync(join(dir, 'part.SLDPRT'), Buffer.from('prt1'));

    srv = await startStaticServer(0);

    const fmtRes = await fetch(`${srv.origin}/api/sample-formats?refresh=1`);
    assert.equal(fmtRes.status, 200);
    const fmtData = await fmtRes.json();
    assert.equal(fmtData.total, 4);
    assert.deepEqual(
      fmtData.formats.map(f => [f.id, f.count]),
      [['sldasm', 3], ['sldprt', 1]],
    );

    const page1 = await (await fetch(`${srv.origin}/api/samples?format=sldasm&offset=0&limit=2`)).json();
    assert.equal(page1.total, 3);
    assert.equal(page1.hasMore, true);
    assert.deepEqual(page1.samples.map(s => s.name), ['grip_1.SLDASM', 'grip_2.SLDASM']);

    const page2 = await (await fetch(`${srv.origin}/api/samples?format=sldasm&offset=2&limit=2`)).json();
    assert.equal(page2.total, 3);
    assert.equal(page2.hasMore, false);
    assert.deepEqual(page2.samples.map(s => s.name), ['grip_3.SLDASM']);

    const search = await (await fetch(`${srv.origin}/api/samples?q=grip_2`)).json();
    assert.equal(search.total, 1);
    assert.equal(search.samples[0].relPath, 'asm/grip_2.SLDASM');

    const exact = await (await fetch(`${srv.origin}/api/samples?path=${encodeURIComponent('asm/grip_3.SLDASM')}`)).json();
    assert.equal(exact.total, 1);
    assert.equal(exact.samples[0].format, 'sldasm');
  } finally {
    if (srv) await srv.close();
    if (prev === undefined) delete process.env.SWZ_SAMPLES_DIR;
    else process.env.SWZ_SAMPLES_DIR = prev;
    rmSync(dir, {recursive: true, force: true});
  }
});
