//////////////////////////////////////////////////////////////////////////
//Desc:  提供与守望者站点同构的静态资源服务（/3d/* 与根路径主题资源），供端到端测试与视觉回放复用。
import {createServer} from 'node:http';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, extname, join, normalize, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defaultLibraryDir, sha256File} from './model-visual/library.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_SAMPLES_DIR = process.env.SWZ_SAMPLES_DIR || resolve(root, 'sample');
const SHA256_RE = /^[a-f0-9]{64}$/;
const REF_FILE_RE = /^[a-z0-9_]+(?:\.unlit)?\.png$/;
const sampleHashCache = new Map();

function cachedSha256(filePath, st) {
  const key = `${filePath}|${st.size}|${st.mtimeMs}`;
  let h = sampleHashCache.get(key);
  if (!h) {
    h = sha256File(filePath);
    sampleHashCache.set(key, h);
  }
  return h;
}

function lookupReferenceBySha(sha) {
  if (!SHA256_RE.test(sha || '')) return null;
  const libDir = defaultLibraryDir();
  const readTier = tier => {
    const refPath = join(libDir, tier, sha, 'reference.json');
    if (!existsSync(refPath)) return null;
    try {
      const ref = JSON.parse(readFileSync(refPath, 'utf8'));
      return {
        tier,
        engine: ref.engine,
        build: ref.build || '',
        captured: ref.captured || '',
        frames: (ref.frames || []).map(f => ({
          view: f.view,
          url: `/api/ref-image?tier=${tier}&sha=${sha}&file=${encodeURIComponent(`${f.view}.png`)}`,
          unlitUrl: f.unlitPng
            ? `/api/ref-image?tier=${tier}&sha=${sha}&file=${encodeURIComponent(`${f.view}.unlit.png`)}`
            : null,
        })),
      };
    } catch {
      return null;
    }
  };
  const primary = readTier('primary');
  const alternate = readTier('alternate');
  if (!primary && !alternate) return null;
  return {sha256: sha, primary, alternate};
}
const MODEL_EXTS = new Set([
  '.glb', '.gltf', '.stp', '.step', '.igs', '.iges', '.sldprt', '.fcstd', '.brep', '.brp',
  '.ifc', '.obj', '.fbx', '.dae', '.stl', '.ply', '.bim', '.off', '.3mf', '.amf', '.3ds', '.wrl',
]);
const COMPANION_EXTS = new Set(['.mtl', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tga']);

function listSampleFiles(samplesDir) {
  if (!existsSync(samplesDir)) return [];
  const results = [];
  const walk = dir => {
    let entries;
    try {
      entries = readdirSync(dir, {withFileTypes: true});
    } catch {
      return;
    }
    const companionsInDir = entries
      .filter(e => e.isFile() && COMPANION_EXTS.has(extname(e.name).toLowerCase()))
      .map(e => ({
        name: e.name,
        relPath: relative(samplesDir, join(dir, e.name)).replaceAll('\\', '/'),
      }));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (!MODEL_EXTS.has(ext)) continue;
        const relPath = relative(samplesDir, full).replaceAll('\\', '/');
        const group = dirname(relPath) === '.' ? 'root' : dirname(relPath);
        const needCompanions = ['.obj', '.gltf', '.dae', '.fbx', '.3ds'].includes(ext);
        const st = statSync(full);
        const sha256 = cachedSha256(full, st);
        const hasRef = existsSync(join(defaultLibraryDir(), 'primary', sha256, 'reference.json'));
        results.push({
          name: entry.name,
          ext: ext.slice(1),
          group,
          relPath,
          sha256,
          hasRef,
          size: st.size,
          companions: needCompanions ? companionsInDir.filter(c => c.name !== entry.name) : [],
        });
      }
    }
  };
  walk(samplesDir);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}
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
      if (pathname === '/preview' || pathname === '/preview/') {
        const previewPath = resolve(root, 'tools', 'preview.html');
        const body = readFileSync(previewPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname === '/api/samples') {
        const samplesDir = resolve(DEFAULT_SAMPLES_DIR);
        const body = Buffer.from(JSON.stringify({samplesDir, samples: listSampleFiles(samplesDir)}), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname === '/api/sample-file') {
        const samplesDir = resolve(DEFAULT_SAMPLES_DIR);
        const rel = url.searchParams.get('path') || '';
        const targetSample = resolve(samplesDir, rel);
        const relCheck = relative(samplesDir, targetSample);
        if (!relCheck || relCheck.startsWith('..') || relCheck.includes(':\\') || !existsSync(targetSample) || !statSync(targetSample).isFile()) {
          res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Sample Not Found');
          return;
        }
        const body = readFileSync(targetSample);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname === '/api/reference') {
        const sha = (url.searchParams.get('sha') || '').toLowerCase();
        const refData = lookupReferenceBySha(sha);
        const body = Buffer.from(JSON.stringify({found: Boolean(refData), reference: refData}), 'utf8');
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname === '/api/ref-image') {
        const tier = url.searchParams.get('tier') === 'alternate' ? 'alternate' : 'primary';
        const sha = (url.searchParams.get('sha') || '').toLowerCase();
        const file = url.searchParams.get('file') || '';
        if (!SHA256_RE.test(sha) || !REF_FILE_RE.test(file)) {
          res.writeHead(400, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Invalid reference image params');
          return;
        }
        const imgPath = join(defaultLibraryDir(), tier, sha, file);
        if (!existsSync(imgPath) || !statSync(imgPath).isFile()) {
          res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
          res.end('Reference Image Not Found');
          return;
        }
        const body = readFileSync(imgPath);
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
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
  console.log(`3dViewer local preview workbench:   ${origin}/preview`);
}
