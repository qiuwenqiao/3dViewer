import * as inputs from './commit-inputs.mjs';
//////////////////////////////////////////////////////////////////////////
//Desc:  验证提交检查范围，以及跳过修饰符、空跑与异常测试统计的拦截。
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import * as gate from './commit-tests.mjs';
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
    'tools/model-visual/inventor/guard.ps1', 'tools/model-visual/inventor/new.test.mjs', 'tests/fixtures/a.step', 'libs/part/swz_solidworks_bg.wasm.gz']) {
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

test('Rust 一次实跑同时核对用例名、收集数、通过数和跳过状态', () => {
  const report = 'running 2 tests\ntest tests::b ... ok\ntest tests::a ... ok\n\n' +
    'test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s\n';
  assert.deepEqual(gate.rustPassedNames(report), ['tests::b','tests::a']);
  for (const [from,to] of [['running 2','running 3'],['2 passed','1 passed'],['0 ignored','1 ignored'],
    ['0 filtered','1 filtered'],['tests::b','tests::a'],['tests::a ... ok','tests::a ... ignored']])
    assert.throws(() => gate.rustPassedNames(report.replace(from,to)), /Rust/);
});

test('WASM 仅重建输入或产物改变的模块，共享输入与工具链变更使相关模块失效', () => {
  const modules = ['solidworks','inventor','phoenix'];
  const changed = (file, tool = 'v1', edited = '') => modules.filter(name => {
    const key = (version, env, output) => gate.wasmDigest(name, [version + '\t' + file], env, [Buffer.from(output)]);
    return key('a','v1','ok') !== key(file ? 'b' : 'a',tool,edited === name ? 'bad' : 'ok');
  });
  assert.deepEqual(changed(''), []);
  assert.deepEqual(changed('crates/part-viewer/src/sldprt/sketch.rs'), ['solidworks']);
  assert.deepEqual(changed('vendor/cadmpeg/codec-inventor/src/lib.rs'), ['inventor']);
  for (const path of ['crates/part-viewer/src/lib.rs','vendor/cadmpeg/container/src/lib.rs','Cargo.lock'])
    assert.deepEqual(changed(path), ['solidworks','inventor']);
  for (const path of ['tools/build-wasm.mjs','.githooks/phoenix-io.rev']) assert.deepEqual(changed(path), modules);
  assert.deepEqual(changed('','v2'), modules);
  assert.deepEqual(changed('','v1','phoenix'), ['phoenix']);
});

test('只改 dev/test 调试信息时校验变更清单，混入业务代码仍要测试对应模块', () => {
  const paths = ['Cargo.toml','crates/model3d-core/Cargo.toml','crates/model3d-ffi/Cargo.toml'];
  const base = '[profile.release]\nopt-level = 2\n';
  const after = '[profile.dev]\ndebug = 0\n\n[profile.test]\ndebug = 0\n\n' + base;
  const changes = new Map(paths.map(path => [path,[base,after]]));
  assert.equal(inputs.cargoInputs(base,true),inputs.cargoInputs(after,true));
  const plan = inputs.testPlan(paths,{changes});
  assert.equal(plan.full, false);
  assert.deepEqual(plan.manifests,paths);
  assert.deepEqual([plan.jobs,plan.specs,plan.units],[[],[],[]]);
  const mixed = inputs.testPlan([...paths,'crates/model3d-core/src/scene.rs'],{changes});
  assert.deepEqual(mixed.jobs,['ffi']);
  assert.throws(() => commitScope(paths,['Cargo.toml'],plan), /Cargo.toml/);
  for (const line of ['debug-assertions = false','overflow-checks = true','opt-level = 1']) {
    const change = new Map([['Cargo.toml',[base,after.replace('debug = 0',line)]]]);
    const affected = inputs.testPlan(['Cargo.toml'],{changes:change});
    assert.ok(affected.jobs.includes('part') && affected.jobs.includes('codec-sldprt'));
    assert.deepEqual(affected.specs,[]);
  }
  const both = new Map([['Cargo.toml',[base,after.replace('opt-level = 2','opt-level = 3')]]]);
  assert.ok(inputs.testPlan(['Cargo.toml'],{changes:both}).jobs.includes('wasm'));
  const release = new Map([['Cargo.toml',[base,base.replace('2','3')]]]);
  assert.deepEqual(inputs.testPlan(['Cargo.toml'],{changes:release}).jobs,['wasm','web']);
});

test('全仓、工作区和 Web 全套各有独立触发条件', () => {
  for (const path of ['Cargo.lock','Cargo.toml']) {
    const plan = inputs.testPlan([path]);
    assert.ok(!plan.full && plan.jobs.includes('part') && plan.jobs.includes('container'));
    assert.ok(!plan.jobs.includes('ffi') && !plan.jobs.includes('step'));
    assert.ok(plan.specs.includes('inventor') && plan.specs.includes('sldprt'));
  }
  for (const path of ['package-lock.json','playwright.commit.config.ts']) {
    const plan = inputs.testPlan([path]);
    assert.deepEqual(plan.specs,['*']);
    assert.ok(!plan.full && !plan.jobs.includes('part') && !plan.jobs.includes('codec-sldprt'));
  }
  const npmPlan = (scripts, dependencies = {}) => inputs.testPlan(['package.json'], {
    changes:new Map([['package.json',['{"scripts":{},"dependencies":{}}',JSON.stringify({scripts,dependencies})]]]),
  });
  assert.deepEqual(npmPlan({'test:commit':'node gate.mjs'}).jobs,[]);
  assert.deepEqual(npmPlan({prepare:'node install.mjs'}).jobs,['install']);
  assert.deepEqual(npmPlan({}, {three:'1'}).specs,['*']);
  assert.deepEqual(npmPlan({}, {acorn:'1'}).jobs,[]);
  assert.deepEqual(npmPlan({}, {pngjs:'1'}).specs,['inventor-replay','sldprt']);
  assert.deepEqual(inputs.testPlan(['vendor/corpus/sample.ipt']).jobs,['codec-inventor']);
  assert.ok(!inputs.testPlan(['tests/fixtures/.gitattributes']).full);
  const forced = inputs.testPlan(['ios/NL3DViewer/test.m'],{forceFull:true});
  assert.ok(forced.full && forced.jobs.includes('ios') && forced.jobs.includes('ffi'));
});

test('全测仅由手动发布入口发起，门禁和空暂存区不构建，未知输入必须明确归属', () => {
  const {scripts} = JSON.parse(readFileSync('package.json','utf8'));
  assert.match(scripts['test:commit'], /commit-tests\.mjs staged$/);
  assert.match(scripts['test:full'], /commit-tests\.mjs full$/);
  for (const paths of [[],['.gitattributes'],['.githooks/pre-commit','.githooks/commit-inputs.mjs',
    '.githooks/build-lock.mjs','.githooks/commit-tests.mjs']]) {
    const plan = inputs.testPlan(paths);
    assert.equal(plan.full,false);
    assert.deepEqual([plan.jobs,plan.specs,plan.units],[[],[],[]]);
  }
  for (const path of ['unknown.xyz','vendor/other/code.rs','tests/fixtures/new.dat']) {
    const plan = inputs.testPlan([path]);
    assert.equal(plan.full,false);
    assert.throws(() => commitScope([path],[],plan),error => error.message.includes(path));
  }
  const files = execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean);
  const plan = inputs.testPlan(files);
  assert.equal(plan.full,false);
  assert.deepEqual(plan.unmapped,[]);
});

test('零件单格式修改只调用本格式 Rust、网格和浏览器，公共修改取并集', () => {
  const lib = execFileSync('git',['show',':crates/part-viewer/src/lib.rs'],{encoding:'utf8'});
  const modules = [...lib.matchAll(/#\[cfg\(feature = "(inventor|solidworks)"\)\]\s+mod (\w+);/g)];
  assert.ok(modules.length >= 6);
  for (const [,owner,name] of modules) {
    const path = 'crates/part-viewer/src/'+name+'.rs';
    const plan = inputs.stagedPlan([path]);
    assert.deepEqual(plan.partFeatures,[owner],path);
    assert.deepEqual(gate.rustTarget('part',plan.partFeatures),
      ['-p','swz-part-viewer','--no-default-features','--features',owner]);
    assert.deepEqual(plan.wasm,[owner],path);
    const inventor = owner === 'inventor';
    assert.deepEqual(plan.specs,inventor ? ['inventor','inventor-modules'] : ['batch-sldprt','part-modules','sldprt']);
    assert.deepEqual(plan.units,inventor ? ['tests/unit/inventor-mesh.test.mjs'] : []);
    const other = inventor ? 'solidworks' : 'inventor';
    assert.equal(gate.wasmDigest(other,['a\t'+path],'1',[]),gate.wasmDigest(other,[],'1',[]));
    const unrelated = ['crates/part-viewer/src/'+(inventor?'sldprt':'inventor')+'.rs'];
    assert.doesNotThrow(() => commitScope([path],unrelated));
    assert.doesNotThrow(() => commitScope(unrelated,[path]));
    assert.throws(() => commitScope([path],[path]),error => error.message.includes(path));
    assert.throws(() => commitScope([path],['crates/part-viewer/src/rims.rs']), /rims/);
  }
  const both = inputs.testPlan(['crates/part-viewer/src/rims.rs']);
  assert.deepEqual(both.partFeatures,['inventor','solidworks']);
  assert.deepEqual(both.wasm,both.partFeatures);
  assert.deepEqual(inputs.testPlan(['crates/part-viewer/src/trimmed.rs','crates/part-viewer/src/sldasm.rs']),both);
  assert.deepEqual(inputs.testPlan(['vendor/cadmpeg/codec-inventor/src/lib.rs']).jobs,['codec-inventor','part','wasm','web']);
  assert.deepEqual(inputs.testPlan(['vendor/cadmpeg/test-support/src/lib.rs']).jobs,
    ['codec-inventor','codec-sldprt','container','test-support']);
});

test('以暂存声明自动识别新模块、目录和子模块，删除及改归属也按影响范围选测', () => {
  const root = 'crates/part-viewer/src/';
  const lib = root+'lib.rs';
  const shared = 'mod common;\n';
  for (const feature of ['inventor','solidworks']) {
    const other = feature === 'inventor' ? 'solidworks' : 'inventor';
    const declaration = '#[cfg(feature = "'+feature+'")]\npub(crate) mod fresh;\n';
    const updated = shared+declaration;
    const plan = (before,after,files) => inputs.testPlan([lib,...files.map(f => root+f)],
      {changes:new Map([[lib,[before,after]]])});
    const expected = inputs.testPlan([root+(feature === 'inventor' ? 'inventor.rs' : 'sldprt.rs')]);
    for (const files of [[],['fresh.rs'],['fresh/mod.rs','fresh/detail.rs']]) {
      assert.deepEqual(plan(shared,updated,files),expected);
      assert.deepEqual(plan(updated,shared,files),expected);
    }
    const both = inputs.testPlan([root+'rims.rs']);
    assert.deepEqual(plan(updated,updated.replace(feature,other),['fresh.rs']),both);
    assert.deepEqual(plan(shared,updated+'fn common_change() {}\n',['fresh.rs']),both);
    assert.deepEqual(plan(shared,updated,['common.rs']),both);
  }
});

test('新模块源码和声明只使本格式的 WASM 缓存失效，未知文件保留两种检查', () => {
  const root = 'crates/part-viewer/src/';
  assert.deepEqual(inputs.testPlan([root+'unknown.rs']).partFeatures,['inventor','solidworks']);
  assert.deepEqual(inputs.testPlan([root+'sldprt/sketch/tests.rs']).partFeatures,['solidworks']);
  const before = 'mod shared;\n';
  const after = before+'#[cfg(feature = "inventor")]\nmod rolling;\n';
  const digest = (name,source,files) => gate.wasmDigest(name,
    ['blob\t'+root+'lib.rs',...files.map(file => 'blob\t'+root+file)],'tool',[],inputs.partModules(source));
  for (const name of ['inventor','solidworks']) {
    const original = digest(name,before,[]);
    const changed = digest(name,after,['rolling.rs']);
    assert.equal(changed === original, name === 'solidworks');
    assert.notEqual(digest(name,after+'fn common_change() {}\n',['rolling.rs']),changed);
  }
});

test('按测试消费者选 WASM，单独改变用例数量只验证对应文件', () => {
  const mesh = 'tests/unit/inventor-mesh.test.mjs';
  const path = '.githooks/test-counts.json';
  const count = n => JSON.stringify({node:{[mesh]:n},browser:{step:31}});
  const plan = inputs.testPlan([path],{changes:new Map([[path,[count(27),count(28)]]])});
  assert.deepEqual(plan,inputs.testPlan([mesh]));
  assert.deepEqual(plan.jobs,['wasm']);
  assert.deepEqual(plan.wasm,['inventor']);
  for (const file of ['source/engine/import/3mfloader.js','source/engine/import/stepmesh.js']) {
    const selected = inputs.testPlan([file]);
    assert.deepEqual(selected.wasm,[]);
    assert.ok(!selected.specs.includes('batch-sldprt'));
  }
  assert.deepEqual(inputs.testPlan(['tests/e2e/batch-3mf.spec.mjs']).wasm,[]);
  assert.deepEqual(inputs.testPlan(['tools/model-visual/inventor/validate.mjs']).wasm,[]);
  assert.deepEqual(inputs.testPlan(['libs/part/swz_solidworks.js']).wasm,['solidworks']);
  assert.deepEqual(inputs.testPlan(['tests/unit/engine.test.mjs']).jobs,[]);
});

test('夹具按索引中的 Rust 引用编译，未选格式的本地测试和夹具不阻塞提交', () => {
  const fixture = name => inputs.stagedPlan(['tests/fixtures/'+name]);
  assert.deepEqual(fixture('perforated-hub.ipt').partFeatures,['inventor']);
  assert.deepEqual(fixture('brass-wheel.ipt').partFeatures,[]);
  assert.deepEqual(fixture('new900/066.3mf').specs,['batch-3mf']);
  assert.deepEqual(fixture('new900/066.3mf').wasm,[]);
  const paths = ['crates/part-viewer/src/inventor.rs'];
  assert.doesNotThrow(() => commitScope(paths,['tests/e2e/sldprt.spec.mjs','tests/fixtures/glass-box.sldprt']));
  for (const path of ['tests/e2e/inventor.spec.mjs','tests/fixtures/vertex-blend.ipt','tests/unit/inventor-mesh.test.mjs'])
    assert.throws(() => commitScope(paths,[path]),error => error.message.includes(path));
});

test('拆分后各组最低执行数仍覆盖原有的 14 个批量模型和 3 个工作线程用例', () => {
  const {browser} = JSON.parse(readFileSync('.githooks/test-counts.json','utf8'));
  for (const [names,minimum] of [[['batch-3mf','batch-cad','batch-sldprt'],14],[['part-modules','inventor-modules'],3]])
    assert.ok(names.reduce((n,name) => n + browser[name],0) >= minimum);
});
