import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {decode, initSync} from '../../libs/part/swz_inventor.js';

initSync({module: gunzipSync(readFileSync(new URL('../../libs/part/swz_inventor_bg.wasm.gz', import.meta.url)))});

function part(name) {
  const mesh = decode('ipt', readFileSync(new URL('../fixtures/' + name + '.ipt', import.meta.url)));
  try {
    return {positions: mesh.positions, indices: mesh.indices, warning: mesh.warning};
  } finally {
    mesh.free();
  }
}

test('IPT 支架的七个变半径过渡面均生成网格，包括引用式缓存', () => {
  const {indices, warning} = part('mount-blends');
  assert.doesNotMatch(warning, /无法显示/);
  assert.ok(indices.length / 3 > 1614);
});

test('IPT 半椭球两极闭合并保留 25 mm 的凸起', () => {
  const {positions, warning} = part('half-ellipsoid');
  let max = 0;
  for (let i = 0; i < positions.length; i += 3) {
    assert.ok(positions[i] >= -1e-5);
    max = Math.max(max, positions[i]);
  }
  assert.ok(Math.abs(max - 25) < 0.02, '凸起高度 ' + max);
  assert.doesNotMatch(warning, /无法显示/);
});

test('IPT 平面螺旋加热管不跨圈补片', () => {
  const {positions, indices} = part('spiral-heater');
  // 管子外径 8 mm，直引脚垂直于螺旋所在平面。螺旋中心没有任何管壁。
  for (let i = 0; i < indices.length; i += 3) {
    let x = 0, y = 0;
    for (let j = 0; j < 3; j++) {
      x += positions[indices[i + j] * 3] / 3;
      y += positions[indices[i + j] * 3 + 1] / 3;
    }
    assert.ok(Math.hypot(x, y) > 85, '三角形落入线圈中心 ' + [x, y]);
  }
  assert.ok(indices.length / 3 > 6000);
});

test('IPT 窄平面线圈的三角形都在内径以外', () => {
  const {positions, indices, warning} = part('thin-coil');
  assert.doesNotMatch(warning, /无法显示/);
  let nearest = Infinity;
  for (let i = 0; i < indices.length; i += 3) {
    let x = 0, z = 0;
    for (let j = 0; j < 3; j++) {
      x += positions[indices[i + j] * 3] / 3;
      z += positions[indices[i + j] * 3 + 2] / 3;
    }
    nearest = Math.min(nearest, Math.hypot(x, z));
  }
  // 内圈为偏心圆弧，管壁距离轴线最近约 58.64 mm。
  assert.ok(nearest > 58.5, '内圈三角形半径 ' + nearest);
});

test('IPT 弹簧的两条接缝不会跨越轴心', () => {
  const {positions, indices} = part('wire-spring');
  let maxSpan = 0;
  for (let i = 0; i < indices.length; i++) {
    const a = indices[i] * 3;
    const b = indices[i % 3 === 2 ? i - 2 : i + 1] * 3;
    maxSpan = Math.max(maxSpan, Math.hypot(positions[a] - positions[b], positions[a + 2] - positions[b + 2]));
  }
  assert.ok(maxSpan < 1.1, '跨圈边长 ' + maxSpan);
});

test('IPT 裁剪过的挤出壁保留全部侧面', () => {
  const {indices, warning} = part('trim-extrusion');
  assert.doesNotMatch(warning, /无法显示/);
  assert.ok(indices.length / 3 > 15000);
});

test('IPT 多环自交圆角不能把整片外叶画到头部', () => {
  const {positions, warning} = part('multi-ring');
  let radius = 0;
  for (let i = 0; i < positions.length; i += 3) radius = Math.max(radius, Math.hypot(positions[i], positions[i + 2]));
  // 最外侧附件伸至 18 mm。错误的环面外叶会伸至 19.87 mm。
  assert.ok(radius < 18.01, '外叶半径 ' + radius);
  assert.doesNotMatch(warning, /无法显示/);
});

test('IPT 龙头多环球面保留开口且不缺面', () => {
  const {positions, warning} = part('spout');
  assert.doesNotMatch(warning, /无法显示/);
  for (let i = 0; i < positions.length; i += 3) assert.ok(Math.abs(positions[i]) < 50);
});

test('IPT 拇指壳变半径圆角的退化端点通过空间边恢复', () => {
  const {warning} = part('thumb-blends');
  assert.doesNotMatch(warning, /无法显示/);
});

test('IPT 编码器的四个带孔窄平面均能三角化', () => {
  const {warning, indices} = part('thin-rings');
  assert.doesNotMatch(warning, /无法显示/);
  assert.ok(indices.length / 3 > 50452);
});

function covers(mesh, d1, d2, x, y) {
  const {positions, indices} = mesh;
  for (let i = 0; i < indices.length; i += 3) {
    const side = [];
    for (let k = 0; k < 3; k++) {
      const a = 3 * indices[i + k], b = 3 * indices[i + (k + 1) % 3];
      side.push((positions[a + d1] - x) * (positions[b + d2] - y) -
        (positions[a + d2] - y) * (positions[b + d1] - x));
    }
    if (side.every(v => v > 0) || side.every(v => v < 0)) return true;
  }
  return false;
}

test('IPT 按钮螺纹不能遮挡轴心的通孔', () => {
  const button = part('threaded-button');
  assert.equal(covers(button, 0, 2, 0.14, 0.23), false);
  assert.equal(covers(button, 0, 2, 14, 1), true);
});

test('IPT 掌骨侧壁的两个横向螺孔都可见', () => {
  const housing = part('two-bores');
  assert.equal(covers(housing, 1, 2, 14.02, 0.07), false);
  assert.equal(covers(housing, 1, 2, 23.02, 0.07), false);
  assert.equal(covers(housing, 1, 2, 19, 0.07), true);
});
