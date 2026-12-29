import {execFileSync} from 'node:child_process';
import {accessSync, chmodSync, constants, existsSync, statSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// npm 也可在源码包或其他仓库的子目录运行，不能把钩子装到上层仓库。
const root = fileURLToPath(new URL('..', import.meta.url));
if (existsSync(resolve(root, '.git'))) {
  const env = {...process.env};
  const git = (...args) => execFileSync('git', args, {cwd:root, env, encoding:'utf8'}).trim();
  for (const name of git('rev-parse','--local-env-vars').split(/\s+/)) delete env[name];

  const hook = resolve(root, '.githooks/pre-commit');
  const active = resolve(root, git('rev-parse','--git-path','hooks/pre-commit'));
  if (active !== hook && (existsSync(active) || git('config','--get','--default','','core.hooksPath'))) {
    throw new Error('检测到已有 Git 钩子配置，请先确认并整合现有钩子，再启用 .githooks。');
  }

  const mode = statSync(hook).mode;
  if (process.platform !== 'win32' && !(mode & 0o100)) chmodSync(hook, mode | 0o100);
  accessSync(hook, constants.X_OK);
  git('config','--local','core.hooksPath','.githooks');
  console.log('已启用 3dViewer 提交门禁');
}
