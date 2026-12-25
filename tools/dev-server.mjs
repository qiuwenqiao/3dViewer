//////////////////////////////////////////////////////////////////////////
//Desc:  提供与守望者站点同构的静态资源服务（/3d/* 与根路径主题资源），供端到端测试与视觉回放复用。
import {createServer} from 'node:http';
import {existsSync, readFileSync, statSync} from 'node:fs';
import {extname, join, normalize, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.gz': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

export function startStaticServer(port = 0) {
  const server = createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/') {
        res.writeHead(302, {Location: '/3d/website/index.html'});
        res.end();
        return;
      }
      let target;
      if (pathname.startsWith('/3d/')) {
        const sub = normalize(pathname.slice('/3d/'.length)).replace(/^(\.\.(\/|\\|$))+/, '');
        target = resolve(root, sub);
      } else {
        const sub = normalize(pathname.slice(1)).replace(/^(\.\.(\/|\\|$))+/, '');
        target = resolve(root, 'public', sub);
      }
      const allowedRoot = pathname.startsWith('/3d/') ? root : resolve(root, 'public');
      if (!target.startsWith(allowedRoot) || !existsSync(target) || !statSync(target).isFile()) {
        res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
        res.end('Not Found');
        return;
      }
      const ext = extname(target).toLowerCase();
      const body = readFileSync(target);
      res.writeHead(200, {
        'Content-Type': mimeTypes[ext] || 'application/octet-stream',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      res.end(body);
    } catch (err) {
      res.writeHead(500, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end(String(err?.message || err));
    }
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolvePromise({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

if (import.meta.main) {
  const port = Number(process.env.PORT || 4173);
  const {origin} = await startStaticServer(port);
  console.log(`3dViewer static server listening at ${origin}/3d/website/index.html`);
}
