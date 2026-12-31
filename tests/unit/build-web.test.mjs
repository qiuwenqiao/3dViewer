import test from 'node:test';
import assert from 'node:assert/strict';
import {closeSync, linkSync, mkdtempSync, openSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildFiles} from '../../tools/build-web.mjs';

test('网页重建时已打开的脚本保持完整，新读取使用新版本，相同输出不重写', async () => {
  const outfile = join(mkdtempSync(join(tmpdir(), 'swz-web-')), 'viewer.js');
  const options = {stdin: {contents: 'window.version = 2;'}, outfile};
  writeFileSync(outfile, 'window.version = 1;');
  const previous = outfile + '.previous';
  linkSync(outfile, previous);
  const old = openSync(outfile, 'r');
  const building = buildFiles(options);
  try {
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(readFileSync(old, 'utf8'), 'window.version = 1;');
  } finally {
    closeSync(old);
  }
  await building;
  assert.equal(readFileSync(previous, 'utf8'), 'window.version = 1;');
  assert.equal(readFileSync(outfile, 'utf8').trim(), options.stdin.contents);
  const before = statSync(outfile, {bigint:true});
  await buildFiles(options);
  const after = statSync(outfile, {bigint:true});
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
});
