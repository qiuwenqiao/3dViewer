//////////////////////////////////////////////////////////////////////////
//Desc:  检查提交用例的跳过声明并校验 Rust、Node 单测和 Playwright 浏览器测试全部真实通过。
import {execFileSync, spawnSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import * as acorn from 'acorn';

// 用已确认的回归用例名校验实际发现的测试，避免文件改名或参数列表缩短造成静默漏测。
const requiredSldprt = JSON.parse(readFileSync(new URL('./sldprt-tests.json', import.meta.url), 'utf8'));

const localGit = 'C:\\Users\\qiuwe\\AppData\\Local\\Atlassian\\SourceTree\\git_local\\cmd\\git.exe';
const gitBin = existsSync(localGit) ? localGit : 'git';
const cargoBin = join(process.env.USERPROFILE || process.env.HOME || '', '.cargo', 'bin');
const childEnv = {
  ...process.env,
  PATH: cargoBin + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH || ''),
};

//////////////////////////////////////////////////////////////////////////
//Desc:  从语法树识别测试修饰符、选项和运行时跳过调用，注释及字符串字面量不误判。
export function checkSource(path, code) {
  let ast;
  try {
    ast = acorn.parse(code, {ecmaVersion: 'latest', sourceType: 'module', locations: true});
  } catch (err) {
    throw new Error(`${path} ${err.message}`);
  }
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'MemberExpression' || node.type === 'Property') {
      const key = node.type === 'MemberExpression' ? node.property : node.key;
      const name = key?.name ?? key?.value;
      if (['skip', 'only', 'todo', 'fixme', 'skipIf', 'runIf'].includes(name)) {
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
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
    }
  }
  visit(ast);
}

function lintSources() {
  const out = execFileSync(
    gitBin,
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'tests', '.githooks', 'tools'],
    {encoding: 'utf8'},
  );
  for (const path of out.split('\0').filter(Boolean)) {
    if (/\.(?:test|spec)\.m?js$/.test(path)) {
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
    console.error(result.stdout);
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
//Desc:  检查零件库是否存在忽略或缺失的用例，并按需核实实际通过数。
//Params: [IN] execute 为 false 时只收集测试，供 Lint 使用
function rustTests(execute) {
  const targets = [['swz-part-viewer', '--lib']];
  for (const target of targets) {
    const args = ['test', '--locked', '-p', ...target, '--'];
    const ignored = rustNames(run('cargo', [...args, '--ignored', '--list']));
    if (ignored.length) {
      throw new Error(`${target.join(' ')} 存在未批准的 #[ignore] 用例: ${ignored.join(', ')}`);
    }
    const all = rustNames(run('cargo', [...args, '--list']));
    checkSldprtTests('rust', all);
    if (!execute) continue;
    if (!all.length) throw new Error(`Rust 普通用例清单为空 ${target.join(' ')}`);
    const output = run('cargo', args);
    const summary = output.match(/^test result: ok\. (\d+) passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;.*$/m);
    if (!summary || Number(summary[1]) !== all.length) {
      console.error(output);
      throw new Error(`Rust 实际通过数与清单不符 ${target.join(' ')}`);
    }
    console.log(target.join(' '), summary[0]);
  }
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

export function passedPlaywright(report) {
  const stats = report.stats;
  if (stats && stats.expected > 0 && stats.skipped === 0 && stats.unexpected === 0 && stats.flaky === 0) {
    return stats.expected;
  }
  throw new Error('Playwright 用例未全部通过 ' + JSON.stringify(stats));
}

function runNodeTests() {
  const files = [...collectTestFiles('tests/unit'), ...collectTestFiles('tools/model-visual')];
  if (!files.length) throw new Error('未找到任何 Node 单元测试文件');
  const output = run(process.execPath, ['--test', '--test-reporter=tap', ...files]);
  const skipped = output.match(/^ok \d+ .* # (?:SKIP|TODO)/gm);
  if (skipped?.length) {
    throw new Error('Node 单测包含跳过或待办项: ' + skipped.join('; '));
  }
  const passMatch = output.match(/^# pass (\d+)\r?$/m);
  const failMatch = output.match(/^# fail (\d+)\r?$/m);
  const skipMatch = output.match(/^# skipped (\d+)\r?$/m);
  const todoMatch = output.match(/^# todo (\d+)\r?$/m);
  const passed = Number(passMatch?.[1] || 0);
  if (!passed || Number(failMatch?.[1] || 0) !== 0 || Number(skipMatch?.[1] || 0) !== 0 || Number(todoMatch?.[1] || 0) !== 0) {
    throw new Error('Node 单测统计未全部通过:\n' + output);
  }
  console.log(`node-test ${passed} passed, 0 skipped`);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从 Playwright 收集或执行结果中核对全部零件用例，包括循环生成的每个样本。
//Params: [IN] args Playwright 命令行参数，--list 只收集测试，不启动浏览器
//Result: 已核对用例名称的 JSON 报告
function playwrightReport(args) {
  const output = run(process.execPath, ['node_modules/@playwright/test/cli.js', ...args, '--reporter=json']);
  const report = JSON.parse(output);
  const names = report.suites
    .filter(suite => suite.file === 'sldprt.spec.mjs')
    .flatMap(suite => suite.specs.map(spec => spec.title));
  checkSldprtTests('playwright', names);
  return report;
}

if (import.meta.main) {
  const [mode, ...args] = process.argv.slice(2);
  if (mode === 'lint' || mode === 'lint-and-test-rust') {
    lintSources();
    // 提交时沿用本次收集的清单核对执行结果，独立 lint 只收集用例。
    rustTests(mode === 'lint-and-test-rust');
    playwrightReport(['test', '--config=playwright.commit.config.ts', '--list']);
  } else if (mode === 'rust') {
    rustTests(true);
  } else if (mode === 'node-test') {
    runNodeTests();
  } else if (mode === 'playwright') {
    const count = passedPlaywright(playwrightReport(args));
    console.log(`playwright ${count} passed, 0 skipped`);
  } else {
    throw new Error('未知的提交测试入口 ' + mode);
  }
}
