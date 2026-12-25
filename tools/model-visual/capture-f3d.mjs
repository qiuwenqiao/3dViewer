//////////////////////////////////////////////////////////////////////////
//Desc:  使用 F3D 4.0 无头命令行按实测包围盒锁定精确正交相机，输出带透明 Alpha 通道的着色图与无光照本征色图。
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {extname, join} from 'node:path';
import * as fflate from 'fflate';
import {canonicalViewAxes, ENGINES, orthonormalBasis} from './formats.mjs';

const F3D_EXE = process.env.SWZ_F3D_EXE || 'C:\\Program Files\\F3D\\bin\\f3d.exe';

function prepareF3dInputFile(file, outDir) {
  // ISO/ASTM 52915 允许 AMF 为 ZIP 压缩包（如 rook.amf），F3D 的 Assimp AMF 读取器仅支持解压后的 XML
  if (extname(file).toLowerCase() === '.amf') {
    const raw = readFileSync(file);
    if (raw.length > 4 && raw[0] === 0x50 && raw[1] === 0x4b && raw[2] === 0x03 && raw[3] === 0x04) {
      const entries = fflate.unzipSync(new Uint8Array(raw));
      const xmlEntry = Object.entries(entries).find(([name]) => name.toLowerCase().endsWith('.amf'))
        || Object.entries(entries)[0];
      if (xmlEntry) {
        const extracted = join(outDir, 'unpacked.amf');
        writeFileSync(extracted, xmlEntry[1]);
        return extracted;
      }
    }
  }
  return file;
}

function probeF3dBoundingBox(file) {
  const out = execFileSync(
    F3D_EXE,
    ['--no-config', '--skip-content-check=true', '--no-render', '--verbose=debug', file],
    {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000},
  );
  const m = out.match(
    /Scene bounding box:\s*([-\d.eE+]+)\s*[^\d-+eE]+\s*x\s*[^\d-+eE]+\s*([-\d.eE+]+),\s*([-\d.eE+]+)\s*[^\d-+eE]+\s*y\s*[^\d-+eE]+\s*([-\d.eE+]+),\s*([-\d.eE+]+)\s*[^\d-+eE]+\s*z\s*[^\d-+eE]+\s*([-\d.eE+]+)/,
  );
  if (!m) {
    throw new Error(`F3D 未能解析出场景包围盒: ${file}`);
  }
  const min = [Number(m[1]), Number(m[3]), Number(m[5])];
  const max = [Number(m[2]), Number(m[4]), Number(m[6])];
  if (![...min, ...max].every(Number.isFinite)) {
    throw new Error(`F3D 场景包围盒包含非法数值: ${m[0]}`);
  }
  return {min, max};
}

export function captureWithF3d(job) {
  if (!existsSync(F3D_EXE)) {
    throw new Error(`未找到 F3D 可执行文件: ${F3D_EXE}`);
  }
  const {file, outDir, size: [width, height], expectedUp = 'Z'} = job;
  mkdirSync(outDir, {recursive: true});
  const effectiveFile = prepareF3dInputFile(file, outDir);

  const bbox = probeF3dBoundingBox(effectiveFile);
  const center = [
    0.5 * (bbox.min[0] + bbox.max[0]),
    0.5 * (bbox.min[1] + bbox.max[1]),
    0.5 * (bbox.min[2] + bbox.max[2]),
  ];
  const corners = [];
  for (const x of [bbox.min[0], bbox.max[0]]) {
    for (const y of [bbox.min[1], bbox.max[1]]) {
      for (const z of [bbox.min[2], bbox.max[2]]) {
        corners.push([x - center[0], y - center[1], z - center[2]]);
      }
    }
  }
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const diag = Math.max(
    Math.hypot(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2]),
    1e-3,
  );

  const axesByView = canonicalViewAxes(expectedUp);
  const frames = [];
  // VTK 在显式传入 --camera-position 时不会用 --camera-view-angle 重算正交 ParallelScale；
  // 采用 0.1° 超长焦投影（物距 ≈ 1146 × 半高，全深度透视误差 < 0.2px）可严格锁定任意三维包围盒的像素比例与中心。
  const viewAngleDeg = 0.1;
  const tanHalf = Math.tan((0.5 * viewAngleDeg * Math.PI) / 180.0);

  for (const [viewName, {normal: nRaw, upHint: uRaw}] of Object.entries(axesByView)) {
    const {right, up, normal} = orthonormalBasis(nRaw, uRaw);
    const xs = corners.map(c => dot(c, right));
    const ys = corners.map(c => dot(c, up));
    const spanX = Math.max(...xs) - Math.min(...xs);
    const spanY = Math.max(...ys) - Math.min(...ys);
    const planarEdgeOn = spanX < diag * 1e-5 || spanY < diag * 1e-5;

    const unit = Math.max(spanX / width, spanY / height, (diag * 0.25) / height) * 1.12;
    const frustumHalfHeight = 0.5 * unit * height;
    const dist = frustumHalfHeight / tanHalf;
    const pos = [
      center[0] + normal[0] * dist,
      center[1] + normal[1] * dist,
      center[2] + normal[2] * dist,
    ];

    const pngPath = join(outDir, `${viewName}.png`);
    const unlitPath = join(outDir, `${viewName}.unlit.png`);

    const commonArgs = [
      '--no-config',
      '--skip-content-check=true',
      effectiveFile,
      `--resolution=${width},${height}`,
      '--no-background=true',
      '--camera-orthographic=false',
      `--camera-focal-point=${center.join(',')}`,
      `--camera-position=${pos.join(',')}`,
      `--camera-view-up=${up.join(',')}`,
      `--camera-view-angle=${viewAngleDeg}`,
      '--anti-aliasing=fxaa',
      '--tone-mapping=false',
      '--ambient-occlusion=false',
      '--hdri-ambient=false',
      '--axis=false',
      '--grid=false',
      '--filename=false',
      '--metadata=false',
      '--verbose=quiet',
    ];

    execFileSync(F3D_EXE, [...commonArgs, `--output=${pngPath}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 90_000,
    });
    execFileSync(F3D_EXE, [...commonArgs, '--unlit=true', `--output=${unlitPath}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 90_000,
    });

    frames.push({
      view: viewName,
      size: [width, height],
      center,
      up,
      right,
      normal,
      unit,
      planarEdgeOn,
      hasUnlit: true,
    });
  }

  writeFileSync(
    join(outDir, 'frames.json'),
    JSON.stringify({engine: ENGINES.F3D, build: '4.0.1', bbox, frames}, null, 2),
    'utf8',
  );
}
