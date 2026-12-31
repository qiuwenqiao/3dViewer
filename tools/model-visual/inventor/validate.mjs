import {PNG} from 'pngjs';
import {BACKGROUND_RGB, canonicalViewAxes, ENGINES, FRAME_SIZE, INVENTOR_BACKGROUND_TOLERANCE, orthonormalBasis} from '../formats.mjs';

export const views = Object.entries(canonicalViewAxes('Y')).map(([view, {normal, upHint}]) => ({
  view, ...orthonormalBasis(normal, upHint),
}));

const near = (x, y, tol = 1e-6) => Number.isFinite(x) && Math.abs(x - y) <= tol;
const vector = (x, y, tol) => x?.length === 3 && y.every((v, i) => near(x[i], v, tol));

export function validateHost(host) {
  if (host?.edition !== 'kProductEditionInventorRO' || host.Major !== 31 || host.Minor !== 2 ||
      host.internalBuild !== 312334000 || host.build !== 334)
    throw new Error('要求 Inventor 2027.2 只读版 Build 334，实际为 ' + JSON.stringify(host));
}

// 使用应用后的活动相机核对视角。只读取临时 Camera 会漏掉四次输出同一画面的情况。
export function validateFrame(frame, bbox, bytes, shot = {view: frame.view}) {
  const axes = views.find(v => v.view === (shot.axis ?? shot.view));
  const {actual, unit, size} = frame;
  const zoom = shot.zoom ?? 1;
  const local = zoom > 1;
  const side = local ? 1024 : 2048;
  if (shot.size && (![1,4,8,16].includes(zoom) || shot.size.length !== 2 ||
      shot.size.some(n => n !== side) || ![shot.x, shot.y].every(n => Number.isFinite(n) && n >= 0 && n <= 1)))
    throw new Error('放大取景参数无效');
  if (!axes || frame.view !== shot.view || size?.length !== 2 || !(shot.size ?? FRAME_SIZE).every((n,i) => n === size[i]) ||
      !Number.isFinite(unit) || unit <= 0 || actual?.perspective !== false)
    throw new Error('视角、尺寸、正交投影或比例无效');
  const span = bbox.max.map((x, i) => x - bbox.min[i]);
  const center = bbox.max.map((x, i) => (x + bbox.min[i]) / 2);
  const project = axis => axis.reduce((s, v, i) => s + Math.abs(v) * span[i], 0);
  const extent = 1.12 * Math.max(project(axes.right), project(axes.up), Math.hypot(...span) / 4);
  const expected = extent / size[0] / zoom;
  const dx = ((shot.x ?? .5) - .5) * extent;
  const dy = (.5 - (shot.y ?? .5)) * extent;
  for (let i = 0; i < 3; i++) center[i] += axes.right[i] * dx + axes.up[i] * dy;
  const delta = actual.eye.map((x,i) => x - actual.target[i]);
  const normal = delta.map(v => v / Math.hypot(...delta));
  const edgeOn = Math.min(project(axes.right), project(axes.up)) < Math.hypot(...span) * 1e-5;
  if (Boolean(frame.planarEdgeOn) !== edgeOn || span.length !== 3 || span.some(n => n < 0) || !near(unit, expected, expected * 1e-8) ||
      !vector(frame.center, center, unit * .01) || !vector(actual.target, center, unit * .01) ||
      !vector(normal, axes.normal) || !vector(actual.up, axes.up) ||
      !['normal','right','up'].every(k => vector(frame[k], axes[k])) ||
      !near(actual.width / unit, size[0], .01) || !near(actual.height / unit, size[1], .01))
    throw new Error('相机朝向、中心或 unit 回读不符');

  const {width, height, data} = PNG.sync.read(bytes);
  if (width !== size[0] || height !== size[1]) throw new Error('PNG 尺寸错误');
  const maxX = project(axes.right) / unit / 2 + 2;
  const maxY = project(axes.up) / unit / 2 + 2;
  const [r, g, b] = BACKGROUND_RGB;
  let pixels = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = (y * width + x) * 4;
      const diff = Math.max(Math.abs(data[k] - r), Math.abs(data[k+1] - g), Math.abs(data[k+2] - b));
      if (data[k+3] !== 255 || (!local && diff > INVENTOR_BACKGROUND_TOLERANCE &&
          (!x || !y || x === width-1 || y === height-1)))
        throw new Error('背景不透明度异常、边界背景异常或模型被裁切');
      if (diff <= INVENTOR_BACKGROUND_TOLERANCE) continue;
      pixels++;
      if (Math.abs(x + .5 - width/2 + dx/unit) > maxX ||
          Math.abs(y + .5 - height/2 - dy/unit) > maxY)
        throw new Error('像素超出包围盒投影，检查工作平面或取景');
    }
  }
  if (!pixels && !(local && shot.allowEmpty))
    throw Object.assign(new Error('PNG 没有前景'), {nativeInk: pixels});
  return pixels;
}

export function validateReference(ref, readBytes, shots = views) {
  validateHost(ref.host);
  if (ref.readOnly !== true || !['ipt', 'iam', 'ipn'].includes(ref.extension) || ref.engine !== ENGINES.INVENTOR || ref.build !== 334 || ref.frames.length !== shots.length)
    throw new Error('Inventor 基准身份或视角数无效');
  for (const shot of shots) {
    const {view} = shot;
    const frame = ref.frames.find(f => f.view === view);
    try {
      if (!frame) throw new Error('缺少标准视角');
      validateFrame(frame, ref.bbox, readBytes(view), shot);
    } catch (e) {
      throw new Error(view + ': ' + e.message);
    }
  }
}
