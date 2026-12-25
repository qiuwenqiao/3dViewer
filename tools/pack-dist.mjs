//////////////////////////////////////////////////////////////////////////
//Desc:  归集统一静态发布包 dist/3d，可直接同步到 RustSwz (public/3d) 和 server (static/3DViewer)。
import {cpSync, mkdirSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist', '3d');
rmSync(dist, {recursive: true, force: true});
mkdirSync(dist, {recursive: true});

for (const name of ['build', 'libs', 'website', 'LICENSE.md']) {
  cpSync(join(root, name), join(dist, name), {recursive: true});
}
console.log('Packaged unified 3dViewer bundle ->', dist);
