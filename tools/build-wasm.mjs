//////////////////////////////////////////////////////////////////////////
//Desc:  用固定依赖编译 SolidWorks / Inventor 零件解析器，生成浏览器按需加载的 WASM 资源。
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';

const root = fileURLToPath(new URL('..', import.meta.url));
const cargoBin = join(process.env.USERPROFILE || process.env.HOME || '', '.cargo', 'bin');
const env = {
  ...process.env,
  PATH: cargoBin + (process.platform === 'win32' ? ';' : ':') + (process.env.PATH || ''),
};

const target = resolve(process.env.CARGO_TARGET_DIR || join(root, 'target'));
const output = join(root, 'libs', 'part');
const pkg = join(target, 'part-web');
const wasm = join(target, 'wasm32-unknown-unknown', 'release', 'swz_part_viewer.wasm');

// 两个特性共用同一链接输出。只构建需要更新的模块，手动构建默认更新全部。
const modules = ['solidworks','inventor','phoenix'];
const selected = new Set(process.argv.length > 2 ? process.argv.slice(2) : modules);
for (const name of selected) if (!modules.includes(name)) throw new Error('未知 WASM 模块 ' + name);
mkdirSync(output, {recursive: true});
for (const format of ['solidworks', 'inventor']) {
  if (!selected.has(format)) continue;
  const name = 'swz_' + format;
  execFileSync('cargo', [
    'build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
    '--manifest-path', join(root, 'Cargo.toml'), '-p', 'swz-part-viewer',
    '--no-default-features', '--features', format, '--target-dir', target,
  ], {stdio: 'inherit', env});
  execFileSync('wasm-bindgen', [
    '--target', 'web', '--no-typescript', '--remove-name-section',
    '--out-dir', pkg, '--out-name', name, wasm,
  ], {stdio: 'inherit', env});
  const binary = readFileSync(join(pkg, name + '_bg.wasm'));
  writeFileSync(join(output, name + '_bg.wasm.gz'), gzipSync(binary, {level: 9}));
  copyFileSync(join(pkg, name + '.js'), join(output, name + '.js'));
  console.log('Built', name, 'WASM ->', output);
}

// GLB 等导入器独立使用同一读取层，不加载零件解析器。
if (selected.has('phoenix')) {
  const input = resolve(root, '../phoenix-io/Cargo.toml');
  const model = resolve(output, '../phoenix');
  // 两个工作区的编译选项不同，复用同一输出目录会覆盖零件解析器链接的 libphoenix_io.rlib。
  const modelTarget = join(target, 'model-input');
  execFileSync('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown',
      '--features', 'model,cad-zstd', '--manifest-path', input, '--target-dir', modelTarget], {stdio: 'inherit', env});
  execFileSync('wasm-bindgen', ['--target', 'web', '--no-typescript', '--remove-name-section',
      '--out-dir', model, join(modelTarget, 'wasm32-unknown-unknown/release/phoenix_io.wasm')], {stdio: 'inherit', env});
  copyFileSync(resolve(root, '../phoenix-io/preview-key.js'), join(model, 'preview-key.js'));
}
