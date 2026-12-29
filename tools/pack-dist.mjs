//////////////////////////////////////////////////////////////////////////
//Desc:  归集统一静态发布包 dist/3d，可直接同步到 RustSwz (public/3d) 和 server (static/3DViewer)。
import {cpSync, mkdirSync, rmSync, statSync, readFileSync} from 'node:fs';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const check = process.argv.includes('--check');
const dist = join(root, check ? 'target/commit-pack' : 'dist', '3d');
if (!check) rmSync(dist, {recursive: true, force: true});
const copied = new Set();
mkdirSync(dist, {recursive: true});

for (const name of ['build', 'libs', 'website', 'LICENSE.md']) {
  cpSync(join(root, name), join(dist, name), {recursive: true, filter(source) {
    copied.add(relative(root, source).replaceAll('\\', '/'));
    return true;
  }});
}

if (check) {
  // 只认可本轮实际打包的资源，不能用上次残留的文件补齐缺项。
  const required = ['LICENSE.md','website/index.html','website/part-worker.js','website/phoenix.js',
    'build/website_dev/step-worker.js','build/website_dev/iges-worker.js',
    'libs/part/swz_solidworks_bg.wasm.gz','libs/part/swz_inventor_bg.wasm.gz',
    'libs/part/swz_solidworks.js','libs/part/swz_inventor.js','libs/phoenix/phoenix_io_bg.wasm',
    'libs/phoenix/phoenix_io.js','libs/phoenix/preview-key.js','libs/rhino3dm.wasm',
    'libs/occt/occt-import-js.wasm','libs/web-ifc.wasm'];
  const html = readFileSync(join(dist,'website/index.html'),'utf8');
  for (const [,url] of html.matchAll(/(?:href|src)="([^"?#]+)/g)) {
    if (!/^(?:[a-z]+:|\/)/i.test(url)) required.push(new URL(url,'https://pack/website/').pathname.slice(1));
  }
  for (const file of required) {
    if (!copied.has(file) || !statSync(join(dist,file)).size) throw new Error('发布包资源缺失或为空: '+file);
  }
}
console.log('Packaged unified 3dViewer bundle ->', dist);
