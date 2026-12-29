//////////////////////////////////////////////////////////////////////////
//Desc:  按暂存内容决定提交检查范围，防止未暂存的构建或测试输入混入验收。
import {execFileSync} from 'node:child_process';

// 构建、开发服务器及视觉工具单测的实际入口和依赖。独立采集器不参与提交测试。
const inputFiles = new Set([
  'Cargo.toml', 'Cargo.lock', 'package.json', 'package-lock.json', 'playwright.commit.config.ts',
  'tools/build-wasm.mjs', 'tools/build-web.mjs', 'tools/dev-server.mjs', 'tools/preview.html',
  'tools/model-visual/lint.mjs', 'tools/model-visual/reviews.jsonl', 'tools/model-visual/audit.mjs',
  'tools/model-visual/formats.mjs', 'tools/model-visual/compare.mjs', 'tools/model-visual/library.mjs',
  'tools/model-visual/inventor/plan.mjs', 'tools/model-visual/inventor/validate.mjs',
  'tools/model-visual/policy.mjs', 'tools/model-visual/replay.mjs',
]);

//////////////////////////////////////////////////////////////////////////
//Desc:  判断工作区路径是否会影响本次构建、测试或跳过标记检查。
//Params: [IN] path Git 返回的仓库相对路径
//Result: 属于提交检查输入时为 true。
function isTestInput(path) {
  return inputFiles.has(path) || /^(?:\.githooks|crates|vendor|libs|public|source|tests|website)\//.test(path)
    || /^tools\/.*\.(?:test|spec)\.m?js$/.test(path);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  仅对仓库根目录和 docs 下的纯 Markdown 提交免跑构建及功能测试。
//Params: [IN] staged 暂存路径，改名须同时包含原路径和新路径
//        [IN] local 未暂存和未跟踪的路径
//Result: docs 表示纯文档，full 表示完整检查。测试输入不一致时抛出错误并列出路径。
export function commitScope(staged, local) {
  if (staged.length && staged.every(path => /^(?:docs\/.*|[^/]+)\.md$/i.test(path))) return 'docs';
  const dirty = local.filter(isTestInput);
  if (dirty.length) throw new Error('测试输入与暂存区不一致：\n' + dirty.join('\n'));
  return 'full';
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取 Git 的零字节分隔路径，保留中文、空格和换行，命令失败时中止提交。
//Params: [IN] args 支持 -z 的 Git 子命令及选项
//Result: 仓库相对路径列表，无改动时为空。
function paths(...args) {
  return execFileSync('git', [...args, '-z'], {encoding: 'utf8'}).split('\0').filter(Boolean);
}

if (import.meta.main) {
  // 禁用改名合并，避免源码改名为 Markdown 后只看到目标路径。
  const staged = paths('diff', '--cached', '--name-only', '--no-renames');
  const local = [...paths('diff', '--name-only', '--no-renames'), ...paths('ls-files', '--others', '--exclude-standard')];
  try {
    console.log(commitScope(staged, local));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
