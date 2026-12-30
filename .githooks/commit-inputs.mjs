//////////////////////////////////////////////////////////////////////////
//Desc:  对暂存路径取依赖并集。按配置影响的工作区选测，门禁核心和未知路径走完整本机检查。
import {execFileSync} from 'node:child_process';

const docs = path => /^(?:docs\/.*|[^/]+)\.md$/i.test(path);
const formats = {
  step: ['step','batch-cad','range-model','kernel-input','viewer-compat'],
  iges: ['iges','range-model','kernel-input'],
  ifc: ['ifc','batch-ifc','range-model','kernel-input'],
  rhino: ['range-model','kernel-input'],
  fbx: ['fbx','batch-fbx','range-model'],
  '3mf': ['3mf','3mf-models','batch-cad','range-model'],
  solidworks: ['sldprt','part-modules','batch-cad','model-loading'],
  inventor: ['inventor','part-modules'],
  mesh: ['mesh-formats','model-loading','transparency','range-model','viewer-compat'],
};

const manifests = ['Cargo.toml','crates/model3d-core/Cargo.toml','crates/model3d-ffi/Cargo.toml'];

// 只识别当前清单的普通单行配置。多行字符串、非标准表名等交给常规工作区检查。
export function cargoInputs(text, release = false) {
  if (/"""|'''/.test(text)) return text;
  return text.split(/(?=^[ \t]*\[)/m).map(block => {
    const [header,...body] = block.trimEnd().split(/\r?\n/);
    if (!/^\s*\[profile\.(dev|test)\]\s*(?:#.*)?$/.test(header)) return block.trimEnd();
    if (release) return '';
    const rest = body.filter(line => !/^\s*debug\s*=\s*(?:[012]|true|false|"[^"]*")\s*(?:#.*)?$/.test(line));
    return rest.length ? [header,...rest].join('\n') : '';
  }).filter(Boolean).join('\n');
}

// 使用 HEAD 和暂存对象。新增、删除与重命名都走常规检查，不拿工作区文件推测提交内容。
export function stagedPlan(staged, forceFull = false) {
  const files = staged.filter(path => manifests.includes(path) || path === 'package.json');
  const changes = new Map();
  if (files.length) {
    for (const path of paths('diff','--cached','--diff-filter=M','--no-renames','--name-only','--',...files)) {
      changes.set(path,['HEAD:',':'].map(prefix => execFileSync('git',['show',prefix+path],{encoding:'utf8'})));
    }
  }
  return testPlan(staged,{changes,forceFull});
}

export function testPlan(staged, {changes = new Map(), forceFull = false} = {}) {
  const jobs = new Set(), specs = new Set(), kernels = new Set(), units = new Set();
  const add = (...keys) => keys.forEach(key => jobs.add(key));
  const browser = (...names) => names.forEach(name => specs.add(name));
  const unit = (...names) => names.forEach(n => units.add('tests/unit/'+n+'.test.mjs'));
  const format = name => {
    if (name === 'mesh') unit('engine','model-range','model-regressions','preview-input');
    if (name === '3mf') unit('3mf','engine');
    if (name === 'fbx') unit('fbx');
    if (name === 'step') unit('step-styles');
    if (name === 'step' || name === 'iges') unit('occt-worker','engine');
    browser('model-loading', ...formats[name]);
  };
  const checks = new Set(), fullReasons = [];
  if (forceFull) fullReasons.push('显式全测');
  else if (!staged.length) fullReasons.push('没有暂存范围');
  const rustWorkspace = () => add('part','test-support','container','codec-sldprt','codec-inventor');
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
      if (cargoInputs(before,true) === cargoInputs(after,true)) {
        if (path === 'Cargo.toml') rustWorkspace();
        else add('ffi');
        continue;
      }
    }
    if (path === 'Cargo.toml' || path === 'Cargo.lock') {
      rustWorkspace();
      format('solidworks');
      format('inventor');
      add('pack');
    } else if (path === 'package.json' || path === 'package-lock.json') {
      if (path === 'package.json') {
        const [before,after] = (change || []).map(text => JSON.parse(text));
        if (!before || !after || ['test:commit','test:full'].some(k => before.scripts?.[k] !== after.scripts?.[k])) {
          fullReasons.push('提交测试入口变更 ' + path);
          continue;
        }
        // 仅修改钩子安装入口时，保留门禁自测与安装脚本检查。
        delete before.scripts?.prepare;
        delete after.scripts?.prepare;
        if (JSON.stringify(before) === JSON.stringify(after)) {
          add('install');
          continue;
        }
      }
      add('unit','visual','pack','step');
      browser('*');
    } else if (path === '.githooks/install.mjs') {
      add('install');
    } else if (path === '.githooks/commit-tests.test.mjs' || path === '.gitignore') {
      // npm 入口总会运行门禁自测和用例静态检查。
      continue;
    } else if (path === '.githooks/test-counts.json') {
      add('unit','visual');
      browser('*');
    } else if (path === '.githooks/phoenix-io.rev') {
      add('part','ffi','pack','unit');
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
      } else if (file === 'test-support' || file === 'container') {
        add('test-support','container','codec-sldprt','codec-inventor','part','ffi');
        format('solidworks');
        format('inventor');
      } else if (file === 'codec-sldprt') {
        add('codec-sldprt','part','ffi');
        format('solidworks');
      } else if (file === 'codec-inventor') {
        add('codec-inventor','part');
        format('inventor');
      } else fullReasons.push('未知上游输入 ' + path);
    } else if (path.startsWith('crates/part-viewer/') || path === '.githooks/sldprt-tests.json') {
      add('part');
      if (!path.endsWith('/inventor.rs')) format('solidworks');
      if (!/\/sld(?:prt|asm)[./]|sldprt-tests\.json/.test(path)) format('inventor');
    } else if (path.startsWith('tools/kernels/')) {
      const targets = file === 'ifc-reader.patch' ? ['ifc'] : file === 'occt-reader.patch' ? ['occt']
        : file === 'model-file.js' ? ['occt','rhino'] : ['occt','rhino','ifc'];
      for (const target of targets) {
        kernels.add(target);
        if (target === 'occt') { format('step'); format('iges'); }
        else format(target);
      }
    } else if (path === 'tools/build-wasm.mjs') {
      add('part','pack');
      browser('*');
    } else if (path === 'tools/pack-dist.mjs') {
      add('pack');
    } else if (path.startsWith('tools/model-visual/')) {
      add('visual');
      if (file === 'replay.mjs' || file === 'library.mjs' || file === 'formats.mjs' || /\/inventor\/validate\.mjs$/.test(path))
        browser('inventor-replay','sldprt');
      if (file === 'formats.mjs') unit('dev-server');
      if (file === 'capture.mjs' || file === 'EdCapture.cs') add('edrawings');
      if (/\/inventor\/(?:SwzCapture\.(?:cs|addin)|build\.ps1|manifest\.json)$/.test(path)) add('plugin');
      if (file === 'capture.mjs' || file.endsWith('capture-freecad.py')) add('freecad');
      if (file === 'capture-blender.py') add('blender');
      if (path.endsWith('.ps1')) add('powershell');
    } else if (path === 'tools/preview.html') {
      add('preview');
      unit('dev-server');
    } else if (/^tests\/unit\/.*\.test\.m?js$/.test(path)) {
      units.add(path);
    } else if (/^tests\/e2e\/.*\.spec\.mjs$/.test(path)) {
      browser(path.slice(10, -9));
    } else if (path === 'tests/e2e/batch-model.mjs') {
      browser('batch-fbx','batch-cad','batch-ifc');
    } else if (path === 'tests/fixtures/.gitattributes') {
      add('part','ffi','step','unit','visual');
      browser('*');
    } else if (path.startsWith('tests/fixtures/')) {
      const ext = path.replace(/\.gz$/, '').split('.').pop().toLowerCase();
      if (['sldprt','ipt','bin'].includes(ext)) {
        add('part');
        format(ext === 'ipt' ? 'inventor' : 'solidworks');
      } else if (['step','stp'].includes(ext) || path.endsWith('/step-samples.mjs')) {
        format('step');
        if (/\/(?:step-samples\.mjs|spring\.step|thread\.step)$/.test(path)) add('step');
      } else if (['igs','iges'].includes(ext)) format('iges');
      else if (['ifc','fbx','3mf'].includes(ext)) format(ext);
      else fullReasons.push('未知夹具 ' + path);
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
      format('solidworks');
      format('inventor');
    } else if (path.endsWith('.css') && ['source','website','public'].includes(root)) {
      browser('viewer-compat','transparency','model-loading');
    } else if (['source','website','public','libs'].includes(root) ||
               ['tools/build-web.mjs','tools/dev-server.mjs'].includes(path)) {
      add('unit','visual');
      if (/^source\/engine\/(core|model|geometry|io)\//.test(path)) add('step');
      browser('*');
    } else if (path === '.gitattributes') {
      fullReasons.push('全仓检出规则变更 ' + path);
    } else if (['.githooks/pre-commit','.githooks/commit-tests.mjs','.githooks/commit-inputs.mjs'].includes(path)) {
      fullReasons.push('门禁核心变更 ' + path);
    } else fullReasons.push('未分类路径 ' + path);
  }
  const full = fullReasons.length > 0;
  if (full) {
    rustWorkspace();
    add('ffi','step','pack','unit','visual','install');
    browser('*');
  }
  if (specs.size || jobs.has('pack')) add('web','wasm');
  return {full, fullReasons, manifests:[...checks].sort(), jobs:[...jobs].sort(), kernels:[...kernels].sort(),
    specs: specs.has('*') ? ['*'] : [...specs].sort(), units: jobs.has('unit') ? ['*'] : [...units].sort()};
}

// 所有读取工作区的任务都检查自己的输入，包括间接调用的脚本、夹具和生成器。
export function commitScope(staged, local, plan = testPlan(staged)) {
  if (staged.length && staged.every(docs)) return 'docs';
  const has = (...names) => names.some(n => plan.jobs.includes(n));
  const dirty = local.filter(path => {
    if (plan.manifests.length && /(?:^|\/)Cargo\.(?:toml|lock)$/.test(path)) return true;
    if (/^\.cargo\/config(?:\.toml)?$/.test(path)) return plan.manifests.length > 0 || has('part','ffi','wasm','container','test-support','codec-sldprt','codec-inventor');
    if (path === 'tools/preview.html') return has('preview','web');
    if (path === 'LICENSE.md') return has('pack');
    if (docs(path)) return false;
    if (/\.(?:test|spec)\.m?js$/.test(path)) return true;
    if (/^(?:\.githooks\/|package(?:-lock)?\.json$)/.test(path)) return true;
    if (path.startsWith('ios/') || path.startsWith('android/')) return has(path.split('/')[0]);
    if (/^crates\/model3d-/.test(path)) return has('ffi','ios','android');
    if (path.startsWith('native/step/')) return has('step');
    if (path.startsWith('tools/kernels/')) return plan.kernels.length > 0;
    if (path === 'tools/pack-dist.mjs') return has('pack');
    if (path.startsWith('vendor/')) return has('part','wasm','ffi','android','ios','container','codec-sldprt','codec-inventor');
    if (/^(?:crates\/|Cargo\.)/.test(path)) return has('part','wasm','test-support','container','codec-sldprt','codec-inventor');
    if (path.startsWith('tools/model-visual/')) {
      if (path === 'tools/model-visual/inventor/guard.ps1' && has('visual')) return true;
      if (/\.(?:cs|addin|ps1|py)$/.test(path)) return has('plugin','edrawings','blender','freecad','powershell');
      return has('visual','web') || plan.units.length > 0;
    }
    if (path.startsWith('tests/fixtures/')) return has('part','ffi','step','web','android','ios') || plan.units.length > 0;
    if (/^(?:source|tests|libs|website|public|tools)\//.test(path) || path === 'playwright.commit.config.ts')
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
