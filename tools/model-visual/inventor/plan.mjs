import {classifyForeground, TILE_SIZE} from '../compare.mjs';
import {views} from './validate.mjs';

export function hdPlan(summary, frames) {
  const reasons = [];
  if (summary.triangleCount >= 20000) reasons.push('三角面数 ≥ 20000');
  if (summary.warning) reasons.push(summary.warning);
  if (frames.some(f => f.metrics?.nativeInk < 4096)) reasons.push('全局前景少于 4096 像素');
  if (frames.some(f => f.metrics?.iou < 90)) reasons.push('全局 IoU 低于 90%');
  if (frames.some(f => f.evidence?.regions?.length || ['pending','regressed'].includes(f.status))) reasons.push('全局差异');
  if (!reasons.length) return [];
  return views.map(v => ({...v, size: [2048,2048], x: .5, y: .5, zoom: 1, reasons}));
}

// 用高清图的二值轮廓定位细节，避免将高光当成几何缺损。
function detailTile(image, other) {
  const {width: w, height: h} = image;
  const {mask} = classifyForeground(image);
  const viewer = classifyForeground(other).mask;
  const scores = new Uint32Array(64);
  const errors = new Uint32Array(64);
  for (let y = 1; y < h; y++) {
    for (let x = 1; x < w; x++) {
      const i = y*w + x;
      const tile = Math.floor(y*8/h)*8 + Math.floor(x*8/w);
      if (mask[i] !== mask[i-1] || mask[i] !== mask[i-w]) scores[tile]++;
      if (mask[i] !== viewer[i]) errors[tile]++;
    }
  }
  const max = Math.max(...errors);
  const mismatch = max >= 32;
  const values = mismatch ? errors : scores;
  const tile = values.indexOf(Math.max(...values));
  // 放大时必须锚定轮廓上的实际像素，尤其是细线只经过网格角落的情形。
  let remaining = Math.ceil(values[tile]/2);
  let anchor;
  const left = tile%8 * w/8;
  const top = Math.floor(tile/8) * h/8;
  for (let y = Math.max(1, top); y < top+h/8 && !anchor; y++) {
    for (let x = Math.max(1, left); x < left+w/8; x++) {
      const i = y*w+x;
      const hit = mismatch ? mask[i] !== viewer[i] : mask[i] !== mask[i-1] || mask[i] !== mask[i-w];
      if (hit && --remaining === 0) {
        anchor = {x: (x+.5)/w, y: (y+.5)/h};
        break;
      }
    }
  }
  return {...(anchor ?? {x: .5, y: .5}), allowEmpty: mismatch,
    zoom: scores[tile] > 1200 ? 16 : 8, reason: mismatch ? '轮廓偏差抽查' : '轮廓密集区抽查'};
}

// 同一邻域的差异合并取景。坐标均相对于完整正交画面，不在旧 PNG 上插值。
export function localPlan(frame, global, image, viewer) {
  const axis = views.find(v => v.view === frame.view);
  const points = [];
  for (const [source, side] of [[frame,2048],[global,512]]) {
    const cols = side/TILE_SIZE;
    for (const tile of source?.evidence?.regions ?? []) {
      points.push({x: (tile%cols+.5)/cols, y: (Math.floor(tile/cols)+.5)/cols, side});
    }
  }
  const shots = [];
  while (points.length) {
    const seed = points[0];
    const distance = p => Math.max(Math.abs(p.x-seed.x), Math.abs(p.y-seed.y)) + TILE_SIZE/p.side/2;
    const close = points.filter(p => distance(p) <= .125);
    const radius = Math.max(...close.map(distance));
    const zoom = radius <= 1/32 ? 16 : radius <= 1/16 ? 8 : 4;
    shots.push({x: seed.x, y: seed.y, zoom, reason: '差异区', regions: close.length, allowEmpty: true});
    for (let i = points.length-1; i >= 0; i--) if (distance(points[i]) <= .5/zoom) points.splice(i,1);
  }
  if (!shots.length) shots.push(detailTile(image, viewer));
  return shots.map((s,i) => ({...axis, ...s, axis: axis.view, view: axis.view+'-roi'+(i+1), size: [1024,1024]}));
}
