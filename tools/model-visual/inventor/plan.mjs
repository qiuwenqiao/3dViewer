import {classifyForeground, TILE_SIZE} from '../compare.mjs';
import {ENGINES} from '../formats.mjs';
import {views} from './validate.mjs';

export function hdPlan(summary, frames) {
  const reasons = [];
  if (summary?.triangleCount >= 20000) reasons.push('三角面数 ≥ 20000');
  if (summary?.warning) reasons.push(summary.warning);
  if (frames.some(f => (f.metrics?.nativeInk ?? f.nativeInk) < 4096)) reasons.push('全局前景少于 4096 像素');
  if (frames.some(f => f.metrics?.iou < 90)) reasons.push('全局 IoU 低于 90%');
  if (frames.some(f => f.evidence?.regions?.length || ['pending','regressed'].includes(f.status))) reasons.push('全局差异');
  if (!reasons.length) return [];
  return views.map(v => ({...v, size: [2048,2048], x: .5, y: .5, zoom: 1, reasons}));
}

// 薄件侧视可能没有覆盖任何像素。采集失败时不存在回放行，
// 仍按实际前景数触发高清复核，原失败记录继续阻止通过。
export function hdPlans(items, {rows, frames, failures}) {
  const hd = new Map();
  for (const {sha256} of items) {
    const row = rows.find(r => r.sha256 === sha256 && r.status === 'ok');
    const shots = hdPlan(row?.primary.summary, [
      ...frames.filter(f => f.id === sha256),
      ...failures.filter(f => f.sha256 === sha256),
    ]);
    if (shots.length) hd.set(sha256, shots);
  }
  return hd;
}

// 用高清图的二值轮廓定位细节，避免将高光当成几何缺损。
function detailTile(image, other) {
  const {width: w, height: h} = image;
  const {mask} = classifyForeground(image, {engine: ENGINES.INVENTOR});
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

// 用高清掩码预测局部取景。积分图只用于选相机，比较时两端仍须原生重绘。
function inkInWindow(image, engine) {
  const {width: w, height: h} = image;
  const {mask} = classifyForeground(image, {engine});
  const stride = w + 1;
  const sums = new Uint32Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += mask[y*w+x];
      sums[(y+1)*stride+x+1] = sums[y*stride+x+1] + row;
    }
  }
  return ({x, y, zoom}) => {
    const r = .5/zoom;
    const l = Math.max(0, Math.round((x-r)*w)), t = Math.max(0, Math.round((y-r)*h));
    const b = Math.min(h, Math.round((y+r)*h)), a = Math.min(w, Math.round((x+r)*w));
    return sums[b*stride+a] - sums[b*stride+l] - sums[t*stride+a] + sums[t*stride+l];
  };
}

// 移心后仍需覆盖整组差异块。若最近原生前景太远，保留孤立多画并另拍轮廓。
function fitWindow(shot, points, nativeInk, viewerInk) {
  const left = Math.min(...points.map(p => p.x - TILE_SIZE/p.side/2));
  const right = Math.max(...points.map(p => p.x + TILE_SIZE/p.side/2));
  const top = Math.min(...points.map(p => p.y - TILE_SIZE/p.side/2));
  const bottom = Math.max(...points.map(p => p.y + TILE_SIZE/p.side/2));
  const positions = (lo, hi) => [lo, (lo+hi)/2, hi];
  let best = {...shot, nativeInk: nativeInk(shot)};
  for (let zoom = shot.zoom; zoom >= 4 && best.nativeInk < 24; zoom /= 2) {
    const r = .5/zoom;
    for (const x of positions(Math.max(0,right-r), Math.min(1,left+r))) {
      for (const y of positions(Math.max(0,bottom-r), Math.min(1,top+r))) {
        const ink = nativeInk({x,y,zoom});
        if (ink > best.nativeInk) best = {...shot, x, y, zoom, nativeInk: ink};
      }
    }
  }
  best.viewerInk = viewerInk(best);
  best.allowEmpty = !best.nativeInk && !!best.viewerInk;
  if (best.allowEmpty) best.reason = '高清仅查看器有前景';
  if (best.x !== shot.x || best.y !== shot.y || best.zoom !== shot.zoom)
    best.adjustedFrom = {x: shot.x, y: shot.y, zoom: shot.zoom};
  return best;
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
  const nativeInk = image && inkInWindow(image, ENGINES.INVENTOR);
  const viewerInk = viewer && inkInWindow(viewer);
  while (points.length) {
    const seed = points[0];
    const distance = p => Math.max(Math.abs(p.x-seed.x), Math.abs(p.y-seed.y)) + TILE_SIZE/p.side/2;
    const close = points.filter(p => distance(p) <= .125);
    const radius = Math.max(...close.map(distance));
    const zoom = radius <= 1/32 ? 16 : radius <= 1/16 ? 8 : 4;
    const shot = {x: seed.x, y: seed.y, zoom, reason: '差异区', regions: close.length};
    shots.push(nativeInk && viewerInk ? fitWindow(shot, close, nativeInk, viewerInk) : shot);
    for (let i = points.length-1; i >= 0; i--) if (distance(points[i]) <= .5/zoom) points.splice(i,1);
  }
  if (!shots.length) {
    const shot = detailTile(image, viewer);
    shots.push({...shot, nativeInk: nativeInk(shot), viewerInk: viewerInk(shot),
      allowEmpty: !nativeInk(shot) && !!viewerInk(shot)});
  }
  if (shots.every(s => s.allowEmpty)) {
    const anchor = detailTile(image, image);
    shots.push({...anchor, nativeInk: nativeInk(anchor), viewerInk: viewerInk(anchor)});
  }
  return shots.map((s,i) => ({...axis, ...s, axis: axis.view, view: axis.view+'-roi'+(i+1), size: [1024,1024]}));
}
