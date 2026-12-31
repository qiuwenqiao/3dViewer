//////////////////////////////////////////////////////////////////////////
//Desc:  检查提交用例的跳过声明并校验 Rust、Node 单测和 Playwright 浏览器测试全部真实通过。
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {run as runTests} from 'node:test';
import {mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve, dirname, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {commitScope, stagedPlan, stagedPaths, localPaths, cargoInputs, partOwner, partLib, stagedModules} from './commit-inputs.mjs';
import * as acorn from 'acorn';
import {lockBuild} from './build-lock.mjs';

// 用已确认的回归用例名校验实际发现的测试，避免文件改名或参数列表缩短造成静默漏测。
const requiredSldprt = JSON.parse(readFileSync(new URL('./sldprt-tests.json', import.meta.url), 'utf8'));

const minimum = JSON.parse(readFileSync(new URL('./test-counts.json', import.meta.url), 'utf8'));
const cargoBin = join(process.env.USERPROFILE || process.env.HOME || '', '.cargo', 'bin');
const childEnv = {
  ...process.env,
  RUST_MIN_STACK: '8388608',
  PATH: cargoBin + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH || ''),
};
for (const key of ['UPDATE_GOLDEN','CADMPEG_AUDIT_IR','SLDPRT_INVENTORY_DIRS']) delete childEnv[key];

//////////////////////////////////////////////////////////////////////////
//Desc:  从语法树识别测试修饰符、选项和运行时跳过调用，注释及字符串字面量不误判。
export function checkSource(path, code) {
  let ast;
  try {
    ast = acorn.parse(code, {ecmaVersion: 'latest', sourceType: 'module', locations: true});
  } catch (err) {
    throw new Error(`${path} ${err.message}`);
  }
  function visit(node, parent, caller) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'MemberExpression' || node.type === 'Property') {
      const key = node.type === 'MemberExpression' ? node.property : node.key;
      const name = key?.name ?? key?.value;
      let target = node.object;
      while (target?.type === 'MemberExpression') target = target.object;
      const runner = ['test','it','describe','suite','t'].includes(target?.name);
      const options = node.type === 'Property' && caller?.type === 'CallExpression' &&
        caller.arguments.includes(parent) && ['test','it','describe','suite'].includes(
          caller.callee.name ?? caller.callee.property?.name);
      if ((runner && ['skip','only','todo','fixme','skipIf','runIf','fail','failIf'].includes(name)) ||
          (options && ['skip','only','todo'].includes(name))) {
        throw new Error(`${path}:${node.loc.start.line} 未批准的测试修饰符 ${name}`);
      }
    }
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'Identifier' &&
      /^(?:xit|xtest|xdescribe|fit|ftest|fdescribe)$/.test(node.callee.name)
    ) {
      throw new Error(`${path}:${node.loc.start.line} 未批准的测试修饰符 ${node.callee.name}`);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, node, parent));
      else if (value && typeof value.type === 'string') visit(value, node, parent);
    }
  }
  visit(ast);
}

function lintSources() {
  const out = execFileSync(
    'git',
    ['ls-files', '-z', '--cached', '--', 'tests', '.githooks', 'tools', 'native'],
    {encoding: 'utf8'},
  );
  const local = new Set(localPaths());
  const source = path => local.has(path) ? execFileSync('git',['show',':'+path],{encoding:'utf8'}) : readFileSync(path,'utf8');
  for (const path of out.split('\0').filter(Boolean)) {
    if (path === 'tests/e2e/part-worker-case.mjs') checkSource(path,source(path));
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)) {
      if (!/^(?:tests\/unit\/.*\.test\.m?js|tests\/e2e\/.*\.spec\.mjs|tools\/model-visual\/.*\.test\.m?js|native\/step\/(?:spring|geometry)\.test\.mjs|\.githooks\/commit-tests\.test\.mjs)$/.test(path))
        throw new Error('未接入提交门禁的用例文件 ' + path);
      checkSource(path,source(path));
    }
  }
}

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
    env: childEnv,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    console.error(result.stdout.slice(-5000));
    throw new Error(`${command} 测试运行失败 ${result.signal ?? result.status}`);
  }
  return result.stdout;
}

export function rustNames(listing) {
  const names = Array.from(listing.matchAll(/^(.+): test\r?$/gm), match => match[1]);
  const summary = listing.match(/^(\d+) tests?, 0 benchmarks?\r?$/m);
  if (!summary || Number(summary[1]) !== names.length || new Set(names).size !== names.length) {
    throw new Error('Rust 用例清单不完整');
  }
  return names;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  核实 SLDPRT 必测用例仍在运行器收集的清单中，缺失时列出用例名并中止提交。
//Params: [IN] runner 清单所属的 rust 或 playwright 运行器
//        [IN] names 运行器实际收集的用例名称，允许新增测试
export function checkSldprtTests(runner, names) {
  const actual = new Set(names);
  const missing = requiredSldprt[runner].filter(name => !actual.has(name));
  if (missing.length) {
    throw new Error(`缺少 SLDPRT ${runner} 回归用例: ${missing.join(', ')}`);
  }
}

// libtest 同时输出收集数、每个通过的测试名和最终统计。只做清单检查时才使用 --list。
export function rustPassedNames(output) {
  const total = output.match(/^running (\d+) tests?\r?$/m);
  const names = Array.from(output.matchAll(/^test (.+) \.\.\. ok\r?$/gm), match => match[1]);
  const summary = output.match(/^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;.*$/m);
  if (!total || !summary || Number(total[1]) !== names.length || Number(summary[1]) !== names.length ||
      new Set(names).size !== names.length || !names.length) {
    throw new Error('Rust 实跑清单或通过数不完整\n' + output.slice(-2000));
  }
  return names;
}

export function rustTarget(job, features) {
  if (job === 'ffi') return ['--manifest-path','crates/model3d-ffi/Cargo.toml'];
  const args = ['-p','swz-part-viewer'];
  if (features.length === 1) args.push('--no-default-features','--features',features[0]);
  return args;
}

function rustTests(job, execute = true, features = ['inventor','solidworks']) {
  const target = rustTarget(job,features);
  const args = ['test','--locked',...target,'--lib','--'];
  if (!execute) {
    const ignored = rustNames(run('cargo', [...args,'--ignored','--list']));
    if (ignored.length) throw new Error('存在未批准的 #[ignore] 用例: ' + ignored.join(', '));
  }
  const output = run('cargo', [...args,...(execute ? ['--format','pretty','--color','never'] : ['--list'])]);
  const names = execute ? rustPassedNames(output) : rustNames(output);
  if (job === 'part' && features.includes('solidworks')) checkSldprtTests('rust', names);
  if (job === 'part' && features.includes('inventor')) {
    const required = ['tests::merges_adjacent_same_color_ranges',
      'inventor::tests::cylinder_wall_keeps_twenty_staggered_holes_across_the_seam',
      'inventor::tests::cylinder_with_aligned_rims_has_a_complete_wall',
      'inventor::tests::spindle_keeps_the_trimmed_band_and_outward_normals',
      'vertex_blend::vertex_blend_survives_viewer_precision',
      'vertex_blend::independent_samples_required_for_vertex_blend'];
    const missing = required.filter(name => !names.includes(name));
    if (missing.length) throw new Error('缺少 IPT Rust 回归用例 ' + missing.join(', '));
  }
  if (!names.length || (job === 'ffi' && names.length < 6)) throw new Error(job + ' Rust 用例清单不完整');
  if (execute) console.log(job, names.length, 'passed, 0 ignored, 0 filtered out');
}

// 同一条 Cargo 命令共享测试特性和编译成果，逐库要求非空、零忽略、零过滤。
function vendorTests(crates) {
  const targets = crates.flatMap(name => ['-p','cadmpeg-'+name]);
  const output = run('cargo',['test','--locked',...targets,'--lib','--','--quiet']);
  const results = output.match(/^test result: ok\. [1-9]\d* passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;.*$/gm);
  if (results?.length !== crates.length) throw new Error('cadmpeg 自测未完整执行\n' + output.slice(-2000));
  console.log('cadmpeg',crates.join(', '),results.join('\n'));
}

function collectTestFiles(dir) {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...collectTestFiles(full));
    else if (/\.test\.m?js$/.test(entry.name)) files.push(full);
  }
  return files.sort();
}

// 预期失败也计入 Playwright expected，必须逐项核对最终状态。
export function passedPlaywright(report) {
  const stats = report.stats;
  const tests = flattenSpecs(report.suites).flatMap(spec => spec.tests);
  if (stats && tests.length > 0 && stats.expected === tests.length && stats.skipped === 0 &&
      stats.unexpected === 0 && stats.flaky === 0 && tests.every(test =>
        test.expectedStatus === 'passed' && test.results.length === 1 && test.results[0].status === 'passed')) {
    return tests.length;
  }
  throw new Error('Playwright 用例未全部通过 ' + JSON.stringify(stats));
}

function flattenSpecs(suites = []) {
  return suites.flatMap(suite => [...suite.specs, ...flattenSpecs(suite.suites)]);
}

// 逐文件核对发现数，防止旧用例被删除或参数化用例缩短后被其他文件的新增项抵消。
export function checkCounts(minimum, counts, selected) {
  const names = selected ?? [...new Set([...Object.keys(minimum), ...counts.keys()])];
  for (const name of names) {
    const count = counts.get(name) ?? 0;
    const required = minimum[name] ?? 1;
    if (count < required) throw new Error(name + ' 仅执行 ' + count + ' 条，至少需要 ' + required + ' 条');
  }
}

async function runNodeTests(plan) {
  const all = plan.units.includes('*');
  const visual = plan.jobs.includes('visual');
  const files = all ? collectTestFiles('tests/unit') : [...plan.units];
  if (visual) files.push(...collectTestFiles('tools/model-visual'));
  const selected = new Set(files.map(f => f.replaceAll('\\','/')));
  for (const file of Object.keys(minimum.node)) {
    if (file.startsWith('tests/') ? all : visual) selected.add(file);
  }
  const counts = new Map();
  let passed = 0;
  for await (const {type,data} of runTests({files})) {
    if (type === 'test:fail' || (type === 'test:pass' && (data.skip || data.todo))) {
      throw new Error('Node 用例失败或未执行: ' + data.name, {cause:data.details.error});
    }
    if (type === 'test:pass' && data.line !== undefined) {
      const file = relative(process.cwd(),data.file).replaceAll('\\','/');
      counts.set(file,(counts.get(file) ?? 0) + 1);
      passed++;
    }
  }
  checkCounts(minimum.node, counts, selected);
  if (!passed) throw new Error('未执行 Node 用例');
  console.log('node-test',passed,'passed, 0 skipped');
}

//////////////////////////////////////////////////////////////////////////
// 直接使用执行报告核对文件及参数化用例，正常提交不再额外启动 --list。
function playwright(specs, list = false) {
  const all = specs.includes('*');
  const expected = all ? readdirSync('tests/e2e',{recursive:true}).filter(name => name.endsWith('.spec.mjs'))
    .map(name => name.replaceAll('\\','/').slice(0,-9)) : specs;
  const args = [fileURLToPath(import.meta.resolve('@playwright/test/cli')), 'test',
    '--config=playwright.commit.config.ts','--reporter=json'];
  if (!all) args.push(...expected.map(name => '[/\\\\]' + name.replace(/[.*+?^$()|[\]\\]/g,'\\$&').replaceAll('/', '[/\\\\]') + '\\.spec\\.mjs$'));
  if (list) args.push('--list');
  const report = JSON.parse(run(process.execPath, args));
  const suites = new Map(report.suites.map(s => [s.file.replaceAll('\\','/').slice(0,-9),flattenSpecs([s])]));
  checkCounts(minimum.browser,new Map([...suites].map(([name,tests]) => [name,tests.length])),all ? undefined : expected);
  if (!expected.length) throw new Error('未收集浏览器用例');
  if (all || expected.includes('sldprt')) checkSldprtTests('playwright', (suites.get('sldprt') ?? []).map(s => s.title));
  if (!list) console.log('playwright', passedPlaywright(report), 'passed, 0 skipped');
}

function execute(command, args, env = childEnv) {
  execFileSync(command, args, {stdio:'inherit',env});
}

function nativeStep() {
  const dir = 'target/step';
  execute('cmake',['-S','native/step','-B',dir,'-DCMAKE_BUILD_TYPE=Release']);
  execute('cmake',['--build',dir,'--config','Release','--target','swz-step']);
  const cache = readFileSync(join(dir,'CMakeCache.txt'),'utf8');
  const configuration = /^CMAKE_CONFIGURATION_TYPES:/m.test(cache) ? 'Release' : '';
  const binary = join(dir, configuration, process.platform === 'win32' ? 'swz-step.exe' : 'swz-step');
  const env = {...childEnv};
  if (process.platform === 'win32') {
    const kernel = cache.match(/^OCCT_KERNEL:FILEPATH=(.+)$/m)[1];
    env.PATH = resolve(dirname(kernel),'../bin') + ';' + env.PATH;
  }
  for (const test of ['geometry','spring']) execute(process.execPath,['native/step/'+test+'.test.mjs',binary],env);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  跨平台静态核对移动端实际调用的 C FFI 符号、头文件声明、Rust 导出和 Android JNI 绑定。
//Params: [IN] os 目标平台（android 或 ios）
function mobileContract(os) {
  const rust = readFileSync('crates/model3d-ffi/src/lib.rs','utf8');
  const exports = new Set([...rust.matchAll(/extern "C" fn (model3d_\w+)\s*\(/g)].map(m => m[1]));
  const header = readFileSync('crates/model3d-ffi/include/model3d_ffi.h','utf8');
  const declared = new Set([...header.matchAll(/\b(model3d_\w+)\s*\(/g)].map(m => m[1]));
  for (const required of ['model3d_can_view_filename','model3d_document_open_path','model3d_document_open_protected_path','model3d_document_free']) {
    if (!declared.has(required)) throw new Error('model3d_ffi.h 缺少声明 ' + required);
  }
  for (const symbol of declared) {
    if (!exports.has(symbol)) throw new Error('model3d-ffi 缺少 Rust 实现 ' + symbol);
  }
  const sources = os === 'android'
    ? ['android/NL3DViewer/Native/NativeBridge.cpp']
    : ['ios/NL3DViewer/NL3DViewerController.m','ios/NL3DViewer/Native/NL3DMetalView.m'];
  const used = new Set();
  for (const file of sources) {
    const code = readFileSync(file,'utf8');
    for (const match of code.matchAll(/\b(model3d_\w+)\s*\(/g)) {
      const symbol = match[1];
      if (!declared.has(symbol) || !exports.has(symbol)) throw new Error(os + ' 调用了未声明或未实现的符号 ' + symbol + ' (' + file + ')');
      used.add(symbol);
    }
  }
  if (!used.size) throw new Error(os + ' 未检测到任何 model3d_* 原生接口调用');
  if (os === 'android') {
    const java = readFileSync('android/NL3DViewer/src/com/itensoft/nl3dviewer/NL3DNativeBridge.java','utf8');
    const cpp = readFileSync('android/NL3DViewer/Native/NativeBridge.cpp','utf8');
    const methods = [...java.matchAll(/\bnative\s+[\w\[\]]+\s+(\w+)\s*\(/g)].map(m => m[1]).sort();
    const bridges = [...cpp.matchAll(/^\s*JNI_FN\(\s*[^,]+,\s*(\w+)\s*\)/gm)].map(m => m[1]).sort();
    if (!methods.length || methods.join() !== bridges.join()) {
      throw new Error('Android JNI 方法不一致 ' + methods.join(',') + ' / ' + bridges.join(','));
    }
  }
  console.log(os, used.size + ' 个原生接口已核对（完整打包测试请运行 npm run test:' + os + '）');
}

function mobile(os) {
  if (os === 'ios' && process.platform !== 'darwin') throw new Error('iOS 组件检查需要装有 Xcode 和模拟器的 macOS');
  if (os === 'android' && process.platform === 'win32') throw new Error('Android 组件检查需要 Linux 或 macOS 的 NDK 和模拟器');
  const base = os + '/NL3DViewer/';
  execute('sh',[base+'build-component.sh']);
  execute('python3',[base+'tests/run-binary-tests.py']);
  if (os === 'android') execute('python3',[base+'tests/run-binary-tests.py','--minify']);
}

// Git 钩子继承的 GIT_INDEX_FILE、GIT_DIR 等不能传给同级独立仓库。
function phoenixRevision() {
  const env = {...childEnv};
  for (const key of run('git',['rev-parse','--local-env-vars']).trim().split(/\s+/)) delete env[key];
  const git = (...args) => execFileSync('git',['-C','../phoenix-io',...args],{encoding:'utf8',env}).trim();
  const rev = git('rev-parse','HEAD');
  if (git('status','--porcelain','--untracked-files=all')) throw new Error('phoenix-io 工作区不干净');
  if (rev !== readFileSync('.githooks/phoenix-io.rev','utf8').trim()) throw new Error('phoenix-io 版本不匹配: '+rev);
}

// 与 part-viewer 的 cfg(feature) 保持一致，未明确归属的零件源码由两种格式共享。
export function wasmDigest(name, entries, toolchain, outputs, modules) {
  const hash = createHash('sha256').update(name).update(toolchain);
  for (const entry of entries) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    if (name === 'phoenix' && /^(?:crates\/|vendor\/|Cargo\.)/.test(path)) continue;
    if (path === partLib && modules) {
      hash.update('\0').update(path).update('\0').update(modules.input(name));
      continue;
    }
    const owner = partOwner(path,modules);
    if (owner && owner !== name) continue;
    if (path.startsWith('vendor/cadmpeg/test-support/')) continue;
    hash.update('\0').update(entry);
  }
  for (const bytes of outputs) hash.update(createHash('sha256').update(bytes).digest());
  return hash.digest('hex');
}

function wasmToolchain() {
  const hash = createHash('sha256').update(JSON.stringify(process.versions));
  for (const [command,flag] of [['cargo','-V'],['rustc','-vV'],['wasm-bindgen','--version']])
    hash.update(run(command,[flag]));
  for (const key of Object.keys(childEnv).filter(k => /^(?:RUST|CARGO_)/i.test(k)).sort())
    hash.update(JSON.stringify([key,childEnv[key]]));
  // Cargo 从调用目录逐级查找配置，最后读取 CARGO_HOME。
  const dirs = new Set([process.env.CARGO_HOME || dirname(cargoBin)]);
  for (let dir = process.cwd(); ; dir = dirname(dir)) {
    dirs.add(join(dir,'.cargo'));
    if (dir === dirname(dir)) break;
  }
  for (const dir of dirs) for (const file of ['config','config.toml']) {
    const path = join(dir,file);
    if (existsSync(path)) hash.update(path).update(readFileSync(path));
  }
  return hash.digest('hex');
}

function buildWasm(modules) {
  const entries = run('git',['ls-files','--stage','-z','--','Cargo.toml','Cargo.lock','crates/part-viewer',
    'vendor/cadmpeg','tools/build-wasm.mjs','.githooks/phoenix-io.rev']).split('\0').filter(Boolean);
  // dev/test 的调试信息不影响 release 产物。
  const manifest = entries.findIndex(entry => entry.endsWith('\tCargo.toml'));
  if (manifest !== -1) {
    const release = cargoInputs(run('git',['show',':Cargo.toml']),true);
    entries[manifest] = createHash('sha256').update(release).digest('hex') + '\tCargo.toml';
  }
  const toolchain = wasmToolchain();
  const artifacts = {
    solidworks: ['libs/part/swz_solidworks.js','libs/part/swz_solidworks_bg.wasm.gz'],
    inventor: ['libs/part/swz_inventor.js','libs/part/swz_inventor_bg.wasm.gz'],
    phoenix: ['libs/phoenix/phoenix_io.js','libs/phoenix/phoenix_io_bg.wasm','libs/phoenix/view-key.js'],
  };
  const receipt = name => 'target/commit-wasm-' + name + '.sha256';
  const digest = name => wasmDigest(name, entries, toolchain, artifacts[name].map(file => readFileSync(file)),
    name === 'phoenix' ? undefined : stagedModules());
  const rebuild = modules.filter(name => !existsSync(receipt(name)) ||
    !artifacts[name].every(file => existsSync(file)) || readFileSync(receipt(name),'utf8') !== digest(name));
  if (!rebuild.length) {
    console.log('WASM 输入、工具链和产物一致，复用',modules.join(', '));
    return;
  }
  console.log('重建 WASM 模块',rebuild.join(', '));
  execute(process.execPath,['tools/build-wasm.mjs', ...rebuild]);
  mkdirSync('target',{recursive:true});
  for (const name of rebuild) writeFileSync(receipt(name),digest(name));
}

async function runPlan(plan) {
  const has = job => plan.jobs.includes(job);
  const external = ['wasm','part','ffi','android','ios'].some(has);
  if (external) phoenixRevision();
  lintSources();
  if (has('install')) execute(process.execPath,['--check','.githooks/install.mjs']);
  for (const path of plan.manifests) {
    run('cargo',['metadata','--locked','--no-deps','--format-version','1','--manifest-path',path]);
    console.log('Cargo 清单校验通过',path);
  }
  for (const job of ['ios','android']) if (has(job)) mobileContract(job);
  const vendors = ['test-support','container','codec-inventor','codec-sldprt'].filter(has);
  if (vendors.length) vendorTests(vendors);
  for (const job of ['ffi','part']) if (has(job)) rustTests(job,true,plan.partFeatures);
  if (has('step')) nativeStep();
  if (has('view')) {
    const scripts = readFileSync('tools/view.html','utf8').matchAll(/<script>([\s\S]*?)<\/script>/g);
    for (const [,code] of scripts) acorn.parse(code,{ecmaVersion:'latest',sourceType:'script'});
  }
  if (has('visual')) {
    execute(process.execPath,['tools/model-visual/lint.mjs']);
    for (const file of readdirSync('tools/model-visual',{recursive:true}).filter(f => f.endsWith('.mjs'))) {
      const path = join('tools/model-visual',file);
      acorn.parse(readFileSync(path,'utf8'),{ecmaVersion:'latest',sourceType:'module',sourceFile:path});
    }
  }
  if (has('powershell')) execute('pwsh',['-NoProfile','-Command',
    'foreach ($file in Get-ChildItem tools/model-visual/inventor/*.ps1) {' +
    '$errors=$null; [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName,[ref]$null,[ref]$errors); if ($errors) {throw $errors}}']);
  if (has('plugin')) execute('pwsh',['-NoProfile','-File','tools/model-visual/inventor/build.ps1']);
  if (has('edrawings') || has('freecad')) {
    const capture = await import('../tools/model-visual/capture.mjs');
    if (has('edrawings')) capture.ensureEdCaptureExe();
    if (has('freecad')) execute(capture.FREECAD_CMD,[resolve('tools/model-visual/test-capture-freecad.py')]);
  }
  if (has('blender')) {
    const python = process.env.SWZ_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
    execute(python,['-c','import ast, pathlib; ast.parse(pathlib.Path("tools/model-visual/capture-blender.py").read_bytes())']);
  }
  if (plan.kernels.length) {
    if (process.platform === 'win32') execute('cmd.exe',['/d','/c','tools\\kernels\\build.cmd', ...plan.kernels]);
    else execute('python3',['tools/kernels/build.py', ...plan.kernels]);
  }
  if (has('wasm')) buildWasm(plan.wasm);
  if (has('web')) execute(process.execPath,['tools/build-web.mjs']);
  if (has('pack')) execute(process.execPath,['tools/pack-dist.mjs','--check']);
  if (plan.units.length || has('visual')) await runNodeTests(plan);
  if (plan.specs.length) playwright(plan.specs);
  if (external) phoenixRevision();
}

if (import.meta.main) {
  const [mode, flag] = process.argv.slice(2);
  if (mode === 'lint') {
    lintSources();
    rustTests('part',false);
    playwright(['*'],true);
  } else if (mode === 'staged' || mode === 'full') {
    const staged = stagedPaths();
    const plan = stagedPlan(staged, mode === 'full');
    console.log('提交检查', JSON.stringify(plan));
    if (flag !== '--plan') {
      const check = () => commitScope(mode === 'full' ? [] : staged,localPaths(),plan);
      if (check() !== 'docs') {
        const lock = plan.jobs.length || plan.kernels.length || plan.specs.length ? await lockBuild() : null;
        try {
          await runPlan(plan);
          check();
        } finally {
          lock?.close();
        }
      }
    }
  } else if (mode === 'android' || mode === 'ios') {
    phoenixRevision();
    mobile(mode);
  } else throw new Error('未知的提交测试入口 ' + mode);
}
