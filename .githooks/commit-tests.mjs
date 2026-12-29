//////////////////////////////////////////////////////////////////////////
//Desc:  检查提交用例的跳过声明并校验 Rust、Node 单测和 Playwright 浏览器测试全部真实通过。
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {run as runTests} from 'node:test';
import {mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync} from 'node:fs';
import {join, resolve, dirname, relative} from 'node:path';
import {fileURLToPath} from 'node:url';
import {commitScope, testPlan, stagedPaths, localPaths} from './commit-inputs.mjs';
import * as acorn from 'acorn';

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
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'tests', '.githooks', 'tools', 'native'],
    {encoding: 'utf8'},
  );
  for (const path of out.split('\0').filter(Boolean)) {
    if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path)) {
      if (!/^(?:tests\/unit\/.*\.test\.m?js|tests\/e2e\/.*\.spec\.mjs|tools\/model-visual\/.*\.test\.m?js|native\/step\/(?:spring|geometry)\.test\.mjs|\.githooks\/commit-tests\.test\.mjs)$/.test(path))
        throw new Error('未接入提交门禁的用例文件 ' + path);
      checkSource(path, readFileSync(path, 'utf8'));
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

//////////////////////////////////////////////////////////////////////////
// 每个库单独核对实跑清单，不给第三方测试传入更新基准或选择外部样本的环境变量。
function rustTests(job, execute = true) {
  const target = job === 'ffi' ? ['--manifest-path','crates/model3d-ffi/Cargo.toml']
    : ['-p', 'swz-part-viewer'];
  const args = ['test','--locked',...target,'--lib','--'];
  if (!execute) {
    const ignored = rustNames(run('cargo', [...args,'--ignored','--list']));
    if (ignored.length) throw new Error('存在未批准的 #[ignore] 用例: ' + ignored.join(', '));
  }
  const names = rustNames(run('cargo', [...args,'--list']));
  if (job === 'part') checkSldprtTests('rust', names);
  if (!names.length || (job === 'ffi' && names.length < 6)) throw new Error(job + ' Rust 用例清单不完整');
  if (!execute) return;
  const output = run('cargo', [...args,'--quiet']);
  const summary = output.match(/^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;.*$/m);
  if (!summary || Number(summary[1]) !== names.length) {
    throw new Error(job + ' Rust 通过数与清单不符\n' + output.slice(-2000));
  }
  console.log(job, summary[0]);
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

// 只有编译输入、同级仓库版本和全部输出内容均与上次成功构建一致时才复用。
function buildWasm(force) {
  const receipt = 'target/commit-wasm.sha256';
  const artifacts = ['libs/phoenix/phoenix_io.js','libs/phoenix/phoenix_io_bg.wasm','libs/phoenix/preview-key.js',
    ...['solidworks','inventor'].flatMap(name => ['libs/part/swz_'+name+'.js','libs/part/swz_'+name+'_bg.wasm.gz'])];
  const source = run('git',['ls-files','--stage','-z','--','Cargo.toml','Cargo.lock','crates/part-viewer',
    'vendor/cadmpeg','tools/build-wasm.mjs','.githooks/phoenix-io.rev']);
  function digest() {
    const hash = createHash('sha256').update(source);
    for (const path of artifacts) hash.update(createHash('sha256').update(readFileSync(path)).digest());
    return hash.digest('hex');
  }
  if (!force && existsSync(receipt) && artifacts.every(f => existsSync(f)) && readFileSync(receipt,'utf8') === digest()) {
    console.log('WASM 输入和产物校验通过，复用已有构建');
    return;
  }
  execute(process.execPath,['tools/build-wasm.mjs']);
  mkdirSync('target',{recursive:true});
  writeFileSync(receipt,digest());
}

async function runPlan(plan) {
  const has = job => plan.jobs.includes(job);
  const external = ['wasm','part','ffi','android','ios'].some(has);
  if (external) phoenixRevision();
  lintSources();
  for (const job of ['ios','android']) if (has(job)) mobile(job);
  const vendors = ['test-support','container','codec-inventor','codec-sldprt'].filter(has);
  if (vendors.length) vendorTests(vendors);
  for (const job of ['ffi','part']) if (has(job)) rustTests(job);
  if (has('step')) nativeStep();
  if (has('preview')) {
    const scripts = readFileSync('tools/preview.html','utf8').matchAll(/<script>([\s\S]*?)<\/script>/g);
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
  if (has('wasm')) buildWasm(plan.full || has('part'));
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
    const plan = testPlan(mode === 'full' ? [...staged,'package.json'] : staged);
    console.log('提交检查', JSON.stringify(plan));
    if (flag !== '--plan') {
      const check = () => commitScope(mode === 'full' ? [] : staged,localPaths(),plan);
      if (check() !== 'docs') {
        await runPlan(plan);
        check();
      }
    }
  } else if (mode === 'android' || mode === 'ios') {
    phoenixRevision();
    mobile(mode);
  } else throw new Error('未知的提交测试入口 ' + mode);
}
