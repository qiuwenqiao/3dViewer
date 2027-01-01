//////////////////////////////////////////////////////////////////////////
//Desc:  对暂存路径取依赖并集。只有显式发布检查才执行全测，未接入的输入需先登记。
import {execFileSync} from 'node:child_process';

const docs = path => /^(?:docs\/.*|[^/]+)\.md$/i.test(path);
const formats = {
  step: ['step','overview','batch-cad','range-model','kernel-input','viewer-compat'],
  iges: ['iges','range-model','kernel-input'],
  ifc: ['ifc','batch-ifc','range-model','kernel-input'],
  rhino: ['range-model','kernel-input'],
  fbx: ['fbx','batch-fbx','range-model'],
  '3mf': ['3mf','3mf-models','batch-3mf','range-model'],
  solidworks: ['sldprt','part-modules','batch-sldprt'],
  inventor: ['inventor','inventor-modules'],
  mesh: ['mesh-formats','model-loading','transparency','range-model','viewer-compat'],
};

const partFormats = ['inventor','solidworks'];
const countsFile = '.githooks/test-counts.json';

export const partLib = 'crates/part-viewer/src/lib.rs';

// 从 crate 根的独立模块声明推导整个子树。只裁掉明确属于另一格式的声明，
// 共享代码、未知条件和无法确定归属的文件都保留在两边的输入中。
export function partModules(source) {
  const owners = new Map();
  const declarations = /^(?:#\[cfg\(\s*feature\s*=\s*"(inventor|solidworks)"\s*\)\]\s*)?(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;[ \t]*(?:\/\/[^\n]*)?(?:\r?\n|$)/gm;
  for (const [,feature,name] of source.matchAll(declarations))
    owners.set(name,owners.has(name) ? undefined : feature);
  const input = feature => source.replace(declarations,(text,owner) => owner && owner !== feature ? '' : text);
  return {owners,input};
}

// 每个钩子进程只在用到零件源码时读取一次索引。工作区的未暂存声明不能改变选测范围。
let indexedModules;
export function stagedModules() {
  return indexedModules ??= partModules(execFileSync('git',['show',':'+partLib],{encoding:'utf8'}));
}

export function partOwner(path, modules) {
  const file = /^crates\/part-viewer\/src\/(\w+)(?:\.rs$|\/)/.exec(path);
  if (file && path !== partLib) return (modules ?? stagedModules()).owners.get(file[1]);
  if (/^(?:vendor\/cadmpeg\/codec-inventor\/|libs\/part\/swz_inventor[._])/.test(path)) return 'inventor';
  if (/^(?:vendor\/cadmpeg\/codec-sldprt\/|libs\/part\/swz_solidworks[._])/.test(path)) return 'solidworks';
}

// 只在提交夹具时读取索引里的 Rust 引用，普通网页样本无需触发本机测试编译。
function rustFixtures() {
  const refs = execFileSync('git',['grep','--cached','-h','-F','tests/fixtures/','--','crates/part-viewer/src'],{encoding:'utf8'});
  return new Set([...refs.matchAll(/tests\/fixtures\/[^"]+/g)].map(m => m[0]));
}

const manifests = ['Cargo.toml','crates/model3d-core/Cargo.toml','crates/model3d-ffi/Cargo.toml'];

// 只识别当前清单的普通单行配置。多行字符串、非标准表名等交给常规工作区检查。
export function cargoInputs(text, release = false, host = false) {
  if (/"""|'''/.test(text)) return text;
  return text.split(/(?=^[ \t]*\[)/m).map(block => {
    const [header,...body] = block.trimEnd().split(/\r?\n/);
    if (host && /^\s*\[profile\.release\]\s*(?:#.*)?$/.test(header)) return '';
    if (!/^\s*\[profile\.(dev|test)\]\s*(?:#.*)?$/.test(header)) return block.trimEnd();
    if (release) return '';
    const rest = body.filter(line => !/^\s*debug\s*=\s*(?:[012]|true|false|"[^"]*")\s*(?:#.*)?$/.test(line));
    return rest.length ? [header,...rest].join('\n') : '';
  }).filter(Boolean).join('\n');
}

// 使用 HEAD 和暂存对象。新增、删除与重命名都走常规检查，不拿工作区文件推测提交内容。
export function stagedPlan(staged, forceFull = false) {
  const files = staged.filter(path => manifests.includes(path) ||
    [partLib,'package.json','package-lock.json',countsFile].includes(path));
  const changes = new Map();
  if (files.length) {
    for (const path of paths('diff','--cached','--diff-filter=M','--no-renames','--name-only','--',...files)) {
      changes.set(path,['HEAD:',':'].map(prefix => execFileSync('git',['show',prefix+path],{encoding:'utf8'})));
    }
  }
  const fixtures = staged.some(path => /^tests\/fixtures\/.*\.(ipt|sldprt|bin)$/i.test(path)) ? rustFixtures() : undefined;
  return testPlan(staged,{changes,forceFull,fixtures});
}

export function testPlan(staged, {changes = new Map(), forceFull = false, fixtures} = {}) {
  const jobs = new Set(), specs = new Set(), kernels = new Set(), units = new Set();
  const partFeatures = new Set(), wasm = new Set(), unmapped = [];
  const add = (...keys) => keys.forEach(key => jobs.add(key));
  const browser = (...names) => names.forEach(name => specs.add(name));
  const unit = (...names) => names.forEach(n => units.add('tests/unit/'+n+'.test.mjs'));
  const part = (owner) => {
    add('part');
    for (const name of owner ? [owner] : partFormats) partFeatures.add(name);
  };
  const format = name => {
    if (name === 'inventor') unit('inventor-mesh');
    if (name === 'mesh') unit('engine','model-range','model-regressions','view-input');
    if (name === '3mf') unit('3mf','engine');
    if (name === 'fbx') unit('fbx');
    if (name === 'step') unit('step-styles');
    if (name === 'step' || name === 'iges') unit('occt-worker','engine');
    browser(...formats[name]);
  };
  const npmDependency = name => {
    if (name === 'acorn') return; // 门禁本身解析所有测试源码。
    if (name === 'pngjs') {
      add('visual');
      browser('sldprt','inventor-replay');
    } else if (['playwright','playwright-core','@playwright/test','fsevents'].includes(name)) {
      browser('*');
      if (name !== '@playwright/test') add('visual');
    } else if (name === 'esbuild' || name.startsWith('@esbuild/') || name === '@simonwep/pickr') {
      browser('*');
    } else {
      add('unit','visual','step');
      browser('*');
    }
  };
  const [previous,current] = changes.get(partLib)?.map(partModules) ?? [];
  const checks = new Set();
  const vendorTests = () => add('test-support','container','codec-sldprt','codec-inventor');
  const rustWorkspace = () => { part(); vendorTests(); };
  for (const path of staged) {
    if (docs(path)) continue;
    const [root, , file] = path.split('/');
    const change = changes.get(path);
    if (manifests.includes(path) && change) {
      const [before,after] = change;
      if (cargoInputs(before) === cargoInputs(after)) {
        checks.add(path);
        continue;
      }
      if (path === 'Cargo.toml' && cargoInputs(before,false,true) === cargoInputs(after,false,true)) {
        partFormats.forEach(format);
        continue;
      }
      if (cargoInputs(before,true) === cargoInputs(after,true)) {
        if (path === 'Cargo.toml') rustWorkspace();
        else add('ffi');
        continue;
      }
    }
    if (path === 'Cargo.toml' || path === 'Cargo.lock') {
      rustWorkspace();
      partFormats.forEach(format);
    } else if (path === 'package.json' || path === 'package-lock.json') {
      if (!change) {
        npmDependency('*');
        continue;
      }
      const [before,after] = change.map(text => JSON.parse(text));
      if (before.scripts?.prepare !== after.scripts?.prepare) add('install');
      const groups = path === 'package.json' ? ['dependencies','devDependencies'] : ['packages'];
      for (const group of groups) {
        const from = before[group] ?? {}, to = after[group] ?? {};
        for (const name of new Set([...Object.keys(from),...Object.keys(to)])) {
          if (JSON.stringify(from[name]) === JSON.stringify(to[name])) continue;
          if (name) npmDependency(name.split('node_modules/').at(-1));
        }
      }
      for (const key of [...groups,'scripts','name','version','private','description']) {
        delete before[key];
        delete after[key];
      }
      if (JSON.stringify(before) !== JSON.stringify(after)) npmDependency('*');
    } else if (path === '.githooks/install.mjs') {
      add('install');
    } else if (path === countsFile) {
      if (change) {
        const [before,after] = change.map(text => JSON.parse(text));
        for (const group of ['browser','node']) {
          for (const name of new Set([...Object.keys(before[group]),...Object.keys(after[group])])) {
            if (before[group][name] === after[group][name]) continue;
            if (group === 'browser') browser(name);
            else units.add(name);
          }
        }
      }
    } else if (['.gitignore','.gitattributes','.githooks/pre-commit','.githooks/build-lock.mjs',
      '.githooks/commit-inputs.mjs','.githooks/commit-tests.mjs','.githooks/commit-tests.test.mjs'].includes(path)) {
      // npm 入口会执行门禁自测和用例静态检查。
      continue;
    } else if (path === '.githooks/phoenix-io.rev') {
      part();
      add('ffi','pack','unit');
      browser('*');
    } else if (path === 'playwright.commit.config.ts') {
      browser('*');
    } else if (root === 'ios' || root === 'android') {
      add(root);
    } else if (/^crates\/model3d-(core|ffi)\//.test(path)) {
      add('ffi');
    } else if (path.startsWith('native/step/')) {
      add('step');
    } else if (path === 'vendor/.gitattributes' || path.startsWith('vendor/corpus/')) {
      if (/\.ipt$/i.test(path)) add('codec-inventor');
      else if (/\.sldprt$/i.test(path)) add('codec-sldprt');
      else add('test-support','container','codec-sldprt','codec-inventor');
    } else if (root === 'vendor') {
      if (/^vendor\/cadmpeg\/(LICENSE(-APACHE)?|NOTICE)$/.test(path)) {
        // 授权说明不是任何编译或用例的输入。
        continue;
      } else if (file === 'test-support') {
        vendorTests();
      } else if (file === 'container') {
        rustWorkspace();
        add('ffi');
        partFormats.forEach(format);
      } else if (partOwner(path)) {
        const owner = partOwner(path);
        add(file);
        if (owner === 'solidworks') add('ffi');
        part(owner);
        format(owner);
      } else unmapped.push(path);
    } else if (path === '.githooks/sldprt-tests.json') {
      part('solidworks');
      browser('sldprt');
    } else if (path.startsWith('crates/part-viewer/')) {
      let owner;
      if (path === partLib && current) {
        const affected = partFormats.filter(name => previous.input(name) !== current.input(name));
        if (affected.length === 1) owner = affected[0];
      } else {
        // 删除或重命名的模块要按原声明选测，不能只查新索引。
        owner = partOwner(path,current) ?? (previous && partOwner(path,previous));
      }
      part(owner);
      if (owner) format(owner);
      else partFormats.forEach(format);
    } else if (path.startsWith('tools/kernels/')) {
      const targets = file === 'ifc-reader.patch' ? ['ifc'] : file === 'occt-reader.patch' ? ['occt']
        : file === 'model-file.js' ? ['occt','rhino'] : ['occt','rhino','ifc'];
      for (const target of targets) {
        kernels.add(target);
        if (target === 'occt') { format('step'); format('iges'); }
        else format(target);
      }
    } else if (path === 'tools/build-wasm.mjs') {
      add('pack');
      unit('inventor-mesh');
      browser('*');
    } else if (path === 'tools/pack-dist.mjs') {
      add('pack');
    } else if (path.startsWith('tools/model-visual/')) {
      add('visual');
      if (path === 'tools/model-visual/inventor/validate.mjs') browser('inventor-replay');
      if (file === 'replay.mjs' || file === 'library.mjs' || file === 'formats.mjs')
        browser('inventor-replay','sldprt');
      if (file === 'formats.mjs') unit('dev-server');
      if (file === 'capture.mjs' || file === 'EdCapture.cs') add('edrawings');
      if (/\/inventor\/(?:SwzCapture\.(?:cs|addin)|CaptureInbox\.cs|BitmapCapture\.cs|build\.ps1|manifest\.json)$/.test(path)) add('plugin');
      if (file === 'capture.mjs' || file.endsWith('capture-freecad.py')) add('freecad');
      if (file === 'capture-blender.py') add('blender');
      if (path.endsWith('.ps1')) add('powershell');
    } else if (path === 'tools/view.html' || path === 'tools/preview.html') {
      add('view');
      unit('dev-server');
    } else if (/^tests\/unit\/.*\.test\.m?js$/.test(path)) {
      units.add(path);
    } else if (/^tests\/e2e\/.*\.spec\.mjs$/.test(path)) {
      browser(path.slice(10, -9));
    } else if (path === 'tests/e2e/batch-model.mjs') {
      browser('batch-fbx','batch-cad','batch-ifc','batch-3mf','batch-sldprt');
    } else if (path === 'tests/e2e/batch-colors.mjs') {
      browser('batch-cad','batch-sldprt');
    } else if (path === 'tests/e2e/part-worker-case.mjs') {
      browser('inventor-modules','part-modules');
    } else if (path === 'tests/fixtures/.gitattributes') {
      part();
      add('ffi','step','unit','visual');
      browser('*');
    } else if (path.startsWith('tests/fixtures/')) {
      const ext = path.replace(/\.gz$/, '').split('.').pop().toLowerCase();
      if (/^tests\/fixtures\/new(?:500|900)\//.test(path) && ['step','stp','3mf','ifc','fbx'].includes(ext)) {
        browser(['step','stp'].includes(ext) ? 'batch-cad' : 'batch-'+ext);
        if (ext === 'fbx') browser('range-model');
      } else if (['sldprt','ipt','bin'].includes(ext)) {
        const owner = ext === 'ipt' ? 'inventor' : 'solidworks';
        if (!fixtures || fixtures.has(path)) part(owner);
        if (owner === 'inventor') {
          unit('inventor-mesh');
          browser('inventor');
        } else browser(path.includes('/new') ? 'batch-sldprt' : 'sldprt');
      } else if (['step','stp'].includes(ext) || path.endsWith('/step-samples.mjs')) {
        format('step');
        if (/\/(?:step-samples\.mjs|spring\.step|thread\.step)$/.test(path)) add('step');
      } else if (['igs','iges'].includes(ext)) format('iges');
      else if (['ifc','fbx','3mf'].includes(ext)) format(ext);
      else if (ext !== 'md') unmapped.push(path);
      if (/\/(?:ball-tip\.sldprt|glass-box\.sldprt|038_lib3mf_RadialRadiator\.3mf)$/.test(path)) add('ffi');
    } else if (path.startsWith('source/engine/import/')) {
      const name = path.slice('source/engine/import/'.length).replace(/^importer/, '');
      const family = name.match(/^(step|iges|ifc|fbx|3mf)/)?.[0];
      if (family) format(family);
      else if (/^(occt|fcstd)\./.test(name)) { format('step'); format('iges'); }
      else if (name === '3dm.js') format('rhino');
      else if (/^(3ds|bim|obj|off|ply|stl|gltf)\.|^three\//.test(name)) format('mesh');
      else { add('unit','visual'); browser('*'); }
      if (['gltf.js','base.js','utils.js'].includes(name)) add('step');
      if (name === 'iges.js') add('visual');
    } else if (path.startsWith('website/part-') || path.startsWith('libs/part/')) {
      const owner = partOwner(path);
      if (owner) format(owner);
      else {
        partFormats.forEach(name => browser(...formats[name]));
        browser('model-loading');
      }
    } else if (path.startsWith('libs/occt/')) {
      format('step');
      format('iges');
    } else if (path.startsWith('libs/web-ifc')) {
      format('ifc');
    } else if (path.startsWith('libs/rhino3dm')) {
      format('rhino');
    } else if (path.startsWith('libs/basis/') || path.startsWith('libs/draco')) {
      format('mesh');
    } else if (path.endsWith('.css') && ['source','website','public'].includes(root)) {
      browser('viewer-compat','transparency','model-loading');
    } else if (path === 'tools/dev-server.mjs') {
      unit('dev-server');
      add('visual');
      browser('*');
    } else if (path === 'tools/build-web.mjs' || path.startsWith('source/website/') ||
               root === 'public' || (root === 'website' && path !== 'website/phoenix.js')) {
      if (path.startsWith('source/website/')) unit('model-regressions');
      if (path === 'tools/build-web.mjs') unit('build-web');
      browser('*');
    } else if (['source','website','libs'].includes(root)) {
      add('unit','visual');
      if (/^source\/engine\/(core|model|geometry|io)\//.test(path)) add('step');
      browser('*');
    } else unmapped.push(path);
  }
  if (forceFull) {
    rustWorkspace();
    add('ffi','step','pack','unit','visual','install');
    browser('*');
  }

  // 浏览器只需加载测试实际使用的解码器。普通文件直接透传，封装的内核输入由各自内核读取。
  if ([...specs].some(name => name !== 'inventor-replay') || jobs.has('pack')) add('web');
  for (const owner of partFormats) {
    if (jobs.has('pack') || specs.has('*') || formats[owner].some(name => specs.has(name))) wasm.add(owner);
  }
  if (jobs.has('unit') || units.has('tests/unit/inventor-mesh.test.mjs')) wasm.add('inventor');
  if (jobs.has('pack') || staged.includes('libs/phoenix/phoenix_io.js')) wasm.add('phoenix');
  if (wasm.size) add('wasm');
  return {full:forceFull, unmapped, partFeatures:[...partFeatures].sort(), wasm:[...wasm].sort(),
    manifests:[...checks].sort(), jobs:[...jobs].sort(), kernels:[...kernels].sort(),
    specs: specs.has('*') ? ['*'] : [...specs].sort(), units: jobs.has('unit') ? ['*'] : [...units].sort()};
}

// 所有读取工作区的任务都检查自己的输入，包括间接调用的脚本、夹具和生成器。
export function commitScope(staged, local, plan = testPlan(staged)) {
  if (staged.length && staged.every(docs)) return 'docs';
  if (plan.unmapped.length) throw new Error('请为以下提交输入补充选测规则：\n' + plan.unmapped.join('\n'));
  const has = (...names) => names.some(n => plan.jobs.includes(n));
  const dirty = local.filter(path => {
    if (plan.manifests.length && /(?:^|\/)Cargo\.(?:toml|lock)$/.test(path)) return true;
    if (/^\.cargo\/config(?:\.toml)?$/.test(path)) return plan.manifests.length > 0 || has('part','ffi','wasm','container','test-support','codec-sldprt','codec-inventor');
    if (path === 'tools/view.html') return has('view','web');
    if (path === 'LICENSE.md') return has('pack');
    if (docs(path)) return false;
    if (path.startsWith('tests/e2e/') && path.endsWith('.spec.mjs'))
      return plan.specs.includes('*') || plan.specs.includes(path.slice(10,-9));
    if (path.startsWith('tests/unit/') && /\.test\.m?js$/.test(path))
      return plan.units.includes('*') || plan.units.includes(path);
    if (/\.(?:test|spec)\.m?js$/.test(path)) return true;
    if (/^(?:\.githooks\/|package(?:-lock)?\.json$)/.test(path)) return true;
    if (path.startsWith('ios/') || path.startsWith('android/')) return has(path.split('/')[0]);
    if (/^crates\/model3d-/.test(path)) return has('ffi','ios','android');
    if (path.startsWith('native/step/')) return has('step');
    if (path.startsWith('tools/kernels/')) return plan.kernels.length > 0;
    if (path === 'tools/pack-dist.mjs') return has('pack');
    const owner = partOwner(path);
    if (owner && !path.endsWith('/Cargo.toml')) {
      return plan.partFeatures.includes(owner) || plan.wasm.includes(owner) || (owner === 'solidworks'
        ? has('codec-sldprt','ffi','android','ios') : has('codec-inventor'));
    }
    if (path.startsWith('vendor/cadmpeg/test-support/') && !path.endsWith('/Cargo.toml'))
      return has('test-support','container','codec-sldprt','codec-inventor');
    if (path.startsWith('vendor/')) return has('part','wasm','ffi','android','ios','container','codec-sldprt','codec-inventor');
    if (/^(?:crates\/|Cargo\.)/.test(path)) return has('part','wasm','test-support','container','codec-sldprt','codec-inventor');
    if (path.startsWith('tools/model-visual/')) {
      if (['tools/model-visual/inventor/guard.ps1','tools/model-visual/inventor/CaptureInbox.cs','tools/model-visual/inventor/BitmapCapture.cs'].includes(path) && has('visual')) return true;
      if (/\.(?:cs|addin|ps1|py)$/.test(path)) return has('plugin','edrawings','blender','freecad','powershell');
      return has('visual','web') || plan.specs.length > 0 || plan.units.length > 0;
    }
    if (path.startsWith('tests/fixtures/')) {
      if (/\.ipt$/i.test(path)) return plan.partFeatures.includes('inventor') || plan.wasm.includes('inventor');
      if (/\.(sldprt|bin)$/i.test(path)) return plan.partFeatures.includes('solidworks') ||
        plan.wasm.includes('solidworks') || has('ffi','android','ios');
      return has('part','ffi','step','web','android','ios') || plan.units.length > 0;
    }
    if (path === 'tests/e2e/part-worker-case.mjs') return plan.specs.some(n =>
      ['*','part-modules','inventor-modules'].includes(n));
    if (path.startsWith('tests/e2e/')) return plan.specs.length > 0;
    if (path === 'playwright.commit.config.ts') return plan.specs.length > 0;
    if (/^(?:source|tests|libs|website|public|tools)\//.test(path))
      return has('web','visual','step') || plan.units.length > 0;
    return plan.full;
  });
  if (dirty.length) throw new Error('测试输入与暂存区不一致：\n' + dirty.join('\n'));
  return 'staged';
}

function paths(command, ...args) {
  return execFileSync('git', [command,'-z',...args], {encoding:'utf8', maxBuffer:16*1024*1024}).split('\0').filter(Boolean);
}

export function stagedPaths() {
  return paths('diff','--cached','--name-only','--no-renames');
}

export function localPaths() {
  return [...paths('diff','--name-only','--no-renames'), ...paths('ls-files','--others','--exclude-standard')];
}

if (import.meta.main) {
  const staged = stagedPaths();
  console.log(commitScope(staged, localPaths(), stagedPlan(staged)));
}
