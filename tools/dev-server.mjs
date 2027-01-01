//////////////////////////////////////////////////////////////////////////
//Desc:  提供与守望者站点同构的静态资源服务（/3d/* 与根路径主题资源），供端到端测试与视觉回放复用。
import {freemem} from 'node:os';
import {createServer} from 'node:http';
import {existsSync, readdirSync, readFileSync, statSync} from 'node:fs';
import {dirname, extname, join, normalize, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defaultLibraryDir} from './model-visual/library.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const samplesRoot = () => resolve(process.env.SWZ_SAMPLES_DIR || resolve(root, 'sample'));
const SHA256_RE = /^[a-f0-9]{64}$/;
const REF_FILE_RE = /^[a-z0-9_]+(?:\.unlit)?\.png$/;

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
const FORMAT_GROUPS = [
  {id: 'sldasm', label: 'SLDASM', exts: ['.sldasm']},
  {id: 'sldprt', label: 'SLDPRT', exts: ['.sldprt']},
  {id: 'step', label: 'STEP (.stp / .step)', exts: ['.stp', '.step']},
  {id: 'iges', label: 'IGES (.igs / .iges)', exts: ['.igs', '.iges']},
  {id: 'gltf', label: 'glTF / GLB', exts: ['.glb', '.gltf']},
  {id: 'obj', label: 'OBJ', exts: ['.obj']},
  {id: 'fbx', label: 'FBX', exts: ['.fbx']},
  {id: 'stl', label: 'STL', exts: ['.stl', '.stla', '.stlb']},
  {id: '3mf', label: '3MF', exts: ['.3mf']},
  {id: 'ifc', label: 'IFC', exts: ['.ifc']},
  {id: 'dae', label: 'DAE', exts: ['.dae']},
  {id: 'ply', label: 'PLY', exts: ['.ply']},
  {id: 'fcstd', label: 'FCStd', exts: ['.fcstd']},
  {id: 'brep', label: 'BREP (.brep / .brp)', exts: ['.brep', '.brp']},
  {id: 'amf', label: 'AMF', exts: ['.amf']},
  {id: '3ds', label: '3DS', exts: ['.3ds']},
  {id: 'wrl', label: 'WRL', exts: ['.wrl']},
  {id: 'bim', label: 'BIM', exts: ['.bim']},
  {id: 'off', label: 'OFF', exts: ['.off']},
];
const EXT_TO_FORMAT = new Map();
for (const group of FORMAT_GROUPS) {
  for (const ext of group.exts) {
    EXT_TO_FORMAT.set(ext, group.id);
  }
}
const MODEL_EXTS = new Set(EXT_TO_FORMAT.keys());
const COMPANION_EXTS = new Set(['.mtl', '.bin', '.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tga']);
const INDEX_CACHE_TTL_MS = 5000;
let cachedIndex = null;

//////////////////////////////////////////////////////////////////////////
//Desc:  轻量扫描样本目录并按格式归类，不读取文件内容或计算哈希，保证万级模型秒开。
export function buildSampleIndex(samplesDir) {
  const all = [];
  const byFormat = new Map(FORMAT_GROUPS.map(g => [g.id, []]));
  const byPath = new Map();
  if (existsSync(samplesDir)) {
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
          const format = EXT_TO_FORMAT.get(ext);
          if (!format) continue;
          let st;
          try {
            st = statSync(full);
          } catch {
            continue;
          }
          const relPath = relative(samplesDir, full).replaceAll('\\', '/');
          const group = dirname(relPath) === '.' ? 'root' : dirname(relPath);
          const needCompanions = ['.obj', '.gltf', '.dae', '.fbx', '.3ds'].includes(ext);
          const item = {
            name: entry.name,
            ext: ext.slice(1),
            format,
            group,
            relPath,
            size: st.size,
            companions: needCompanions ? companionsInDir.filter(c => c.name !== entry.name) : [],
          };
          all.push(item);
          byFormat.get(format).push(item);
          byPath.set(relPath, item);
        }
      }
    };
    walk(samplesDir);
  }
  all.sort((a, b) => a.relPath.localeCompare(b.relPath));
  for (const list of byFormat.values()) {
    list.sort((a, b) => a.relPath.localeCompare(b.relPath));
  }
  const formats = FORMAT_GROUPS
    .map(g => ({
      id: g.id,
      label: g.label,
      exts: g.exts.map(e => e.slice(1)),
      count: byFormat.get(g.id).length,
    }))
    .filter(f => f.count > 0);
  return {samplesDir, total: all.length, formats, byFormat, byPath, all};
}

function getSampleIndex(samplesDir, forceRefresh = false) {
  const now = Date.now();
  if (
    !forceRefresh &&
    cachedIndex &&
    cachedIndex.samplesDir === samplesDir &&
    now - cachedIndex.at < INDEX_CACHE_TTL_MS
  ) {
    return cachedIndex.data;
  }
  const data = buildSampleIndex(samplesDir);
  cachedIndex = {samplesDir, at: now, data};
  return data;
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
      if (pathname === '/api/local-available-memory' && req.headers.host === '127.0.0.1:' + req.socket.localPort) {
        res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
        res.end(String(freemem()));
        return;
      }
      if (pathname === '/') {
        res.writeHead(302, {Location: '/3d/website/index.html'});
        res.end();
        return;
      }
      if (pathname === '/view' || pathname === '/view/') {
        const viewPath = resolve(root, 'tools', 'view.html');
        const body = readFileSync(viewPath);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname === '/api/sample-formats') {
        const samplesDir = samplesRoot();
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const index = getSampleIndex(samplesDir, forceRefresh);
        const body = Buffer.from(
          JSON.stringify({samplesDir, total: index.total, formats: index.formats}),
          'utf8',
        );
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname === '/api/samples') {
        const samplesDir = samplesRoot();
        const forceRefresh = url.searchParams.get('refresh') === '1';
        const index = getSampleIndex(samplesDir, forceRefresh);
        const exactPath = url.searchParams.get('path');
        if (exactPath) {
          const item = index.byPath.get(exactPath) || null;
          const samples = item ? [item] : [];
          const body = Buffer.from(
            JSON.stringify({samplesDir, total: samples.length, offset: 0, limit: 1, hasMore: false, samples}),
            'utf8',
          );
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': body.length,
            'Cache-Control': 'no-store',
          });
          res.end(body);
          return;
        }
        const format = (url.searchParams.get('format') || '').toLowerCase();
        const q = (url.searchParams.get('q') || '').trim().toLowerCase();
        const offset = Math.max(0, Number.parseInt(url.searchParams.get('offset') || '0', 10) || 0);
        const rawLimit = Number.parseInt(url.searchParams.get('limit') || '100', 10);
        const limit = Math.min(500, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 100));
        let source = format ? (index.byFormat.get(format) || []) : index.all;
        if (q) {
          source = source.filter(s => s.relPath.toLowerCase().includes(q));
        }
        const slice = source.slice(offset, offset + limit);
        const body = Buffer.from(
          JSON.stringify({
            samplesDir,
            total: source.length,
            offset,
            limit,
            hasMore: offset + slice.length < source.length,
            samples: slice,
          }),
          'utf8',
        );
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        res.end(body);
        return;
      }
      if (pathname === '/api/sample-file') {
        const samplesDir = samplesRoot();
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
      // 仅回环开发服务能代表浏览器所在的机器，发布到远端的静态网页不含此标记。
      const body = pathname === '/3d/website/index.html'
        ? Buffer.from(readFileSync(target, 'utf8').replace('</head>', '<meta name="local-memory-monitor"></head>'))
        : readFileSync(target);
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
  console.log(`3dViewer local view workbench:   ${origin}/view`);
}
