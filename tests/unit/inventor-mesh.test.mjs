import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';
import {Ray, Triangle, Vector3} from 'three';
import {decode, initSync} from '../../libs/part/swz_inventor.js';

initSync({module: gunzipSync(readFileSync(new URL('../../libs/part/swz_inventor_bg.wasm.gz', import.meta.url)))});

function part(name) {
  const mesh = decode('ipt', readFileSync(new URL('../fixtures/' + name + '.ipt', import.meta.url)));
  try {
    return {specular: mesh.specular, colors: mesh.color_values, ranges: mesh.color_ranges, positions: mesh.positions, normals: mesh.normals, indices: mesh.indices, warning: mesh.warning};
  } finally {
    mesh.free();
  }
}

function checkNormalGap(positions, indices, samples) {
  const tri = new Triangle(), hit = new Vector3();
  for (const [point, normal] of samples) {
    const ray = new Ray(new Vector3(...point), new Vector3(...normal).normalize());
    let gap = Infinity;
    for (let i = 0; i < indices.length; i += 3) {
      tri.a.fromArray(positions, indices[i] * 3);
      tri.b.fromArray(positions, indices[i+1] * 3);
      tri.c.fromArray(positions, indices[i+2] * 3);
      if (ray.intersectTriangle(tri.a, tri.b, tri.c, false, hit)) {
        gap = Math.min(gap, hit.distanceTo(ray.origin));
      }
    }
    assert.ok(gap <= .01, '曲面法向偏差 ' + gap + ' mm');
  }
}

test('IPT 支架的七个变半径过渡面均生成网格，包括引用式缓存', () => {
  const {indices, normals, warning} = part('mount-blends');
  assert.doesNotMatch(warning, /无法显示/);
  assert.ok(indices.length / 3 > 1614);
  // 仅检查面内共边。固定修剪边的端点法线可以跨越尖角。
  const edges = new Set(), a = new Vector3(), b = new Vector3();
  let maxAngle = 0;
  for (let i = 0; i < indices.length; i += 3) {
    for (let j = 0; j < 3; j++) {
      const p = indices[i+j], q = indices[i+(j+1)%3];
      if (edges.has(q + ',' + p)) {
        const angle = a.fromArray(normals, 3*p).angleTo(b.fromArray(normals, 3*q));
        maxAngle = Math.max(maxAngle, angle);
      }
      edges.add(p + ',' + q);
    }
  }
  assert.ok(maxAngle > 0 && maxAngle <= .25, '支架面内法线转角 ' + maxAngle);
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
  // 7 号面超限点位于三角形重心，单测边中点无法发现。
  checkNormalGap(positions, indices, [
    [[-.136953692, 151.723484573, 3.607054839], [.03423841, -.43087118, -.90176369]],
  ]);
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

test('IPT 龙头多环球面保留开口且单环锥螺纹精度达标', () => {
  const {positions, warning} = part('spout');
  assert.ok(positions.every((v, i) => i % 3 !== 1 || v < 33.5), '球冠穿出手柄上端');
  assert.doesNotMatch(warning, /无法显示|预览精度未确认/);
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

test('IPT 装配盒不输出浏览器中关闭可见性的第二实体', () => {
  const {positions, indices} = part('hidden-housing');
  assert.ok(indices.length > 1000);
  const xs = positions.filter((_, i) => i % 3 === 0);
  assert.ok(xs.some(x => x < -23));
  assert.ok(xs.every(x => x <= 26.51), '关闭可见性的外层包络仍在网格里');
});

test('IPT 无内嵌外观资产的黄铜蜗轮保留渲染样式中的漫反射色', () => {
  const {colors, ranges, indices} = part('brass-wheel');
  assert.equal(colors.length, 4);
  assert.equal(ranges.at(-1), indices.length / 3 - 1);
  assert.ok(colors.every((x, i) => Math.abs(x - [.796, .604, .231, 1][i]) < .002));
});

test('IPT 偏置外壳保留两处矩形贯通窗口', () => {
  const shell = part('offset-shell');
  assert.equal(covers(shell, 1, 2, -3, 78), false, '半圆缺口不应被偏置内壁挡住');
  assert.equal(covers(shell, 1, 2, -3, 65), true);
  assert.equal(covers(shell, 0, 2, -25.1, 62.1), false);
  assert.equal(covers(shell, 0, 2, 25.1, 62.1), false);
  assert.equal(covers(shell, 0, 2, 1.1, 62.1), true);
});

test('IPT 球面开口不能补成未裁剪的球冠', () => {
  const {positions} = part('trimmed-cap');
  assert.ok(positions.some((v, i) => i % 3 === 2 && v > 10.6));
  assert.ok(positions.every((v, i) => i % 3 !== 2 || v <= 10.84));
});

test('IPT 无控制网的两处八边顶点过渡面恢复原件中的面片', () => {
  const {positions, warning} = part('vertex-blend');
  assert.doesNotMatch(warning, /无法显示/);
  assert.ok(positions.some((x, i) => i % 3 === 0 && Math.abs(x + 9.42952) < .0001 &&
    Math.abs(positions[i + 1] + 67.28583) < .0001 && Math.abs(positions[i + 2] - 36.32472) < .0001));
});

test('IPT 实体白色与按面指定的红色、黑色均保留，局部覆盖优先', () => {
  const {colors} = part('vertex-blend');
  const has = rgba => colors.some((_, i) => i % 4 === 0 &&
    rgba.every((v, j) => Math.abs(colors[i + j] - v) < .002));
  assert.ok(has([.96, .96, .96, 1]), '白色实体');
  assert.ok(has([.7, 0, 0, 1]), '红色面');
  assert.ok(has([.04, .04, .04, 1]), '黑色面');
  assert.ok(has([.64, .72, .81, 1]), '浅钢蓝覆盖色');
});

test('IPT 半透明外壳保留原件 46% 的不透明度', () => {
  const {colors} = part('offset-shell');
  assert.ok(colors.length && colors.every((value, i) => i % 4 !== 3 || Math.abs(value - .46) < .001));
});

test('IPT 指节壳体圆角不跨过侧孔', () => {
  const shell = part('side-cutout');
  assert.equal(covers(shell, 0, 2, -18.8, -31.7), false);
  assert.equal(covers(shell, 0, 2, -16, -31.7), true);
});

test('IPT 掌骨轴圆柱不跨过侧孔', () => {
  const shaft = part('trimmed-shaft');
  assert.equal(covers(shaft, 0, 1, 5.51, 3.3), false);
  assert.equal(covers(shaft, 0, 1, 5.31, 3.3), true);
});

test('IPT 挤出件两端平面与圆角共边不透背景', () => {
  const shell = part('trim-extrusion');
  // 沿 Z 穿过两个对称端面。平面与圆角若各自离散，共边处会同时漏光。
  for (const [x, y] of [[35.473669, -26.510317], [28.930717, -22.885302]]) {
    assert.ok(covers(shell, 0, 1, x, y), '端面裂缝 ' + [x, y]);
  }
});

test('IPT 深色塑料保留白色镜面反射与文件中的光泽指数', () => {
  const {colors, specular} = part('spout');
  assert.deepEqual(Array.from(colors, c => Math.round(c * 255)), [5, 5, 5, 255]);
  assert.deepEqual(Array.from(specular ?? []), [1, 1, 1, 51.5]);
  assert.equal(part('trim-extrusion').specular.length, 0, '面级覆盖不能继承默认镜面色');
});

test('IPT 装配盒的斜切小圆柱和过极点的半球均达到预览精度', () => {
  const {positions, warning} = part('hidden-housing');
  assert.equal(warning, '');
  const cap = [];
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i] - 3.5, y = positions[i + 1] - 13, z = positions[i + 2] + 5.375;
    if (Math.abs(Math.hypot(x, y, z) - .25) < .00001 && Math.abs(y) > .001) cap.push(y);
  }
  assert.ok(cap.length > 40 && Math.max(...cap) - Math.min(...cap) < .251);
});

test('IPT 涡轮的二十片周期放样均收敛，保留叶尖且不耗尽细分预算', () => {
  const {positions, normals, indices, warning} = part('perforated-hub');
  assert.equal(warning, '');
  assert.ok(indices.length / 3 < 1500000);
  const tips = new Set();
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = positions.subarray(i, i + 3);
    if (Math.hypot(x, y) > 54 && z < -10) tips.add(Math.floor((Math.atan2(y, x) + Math.PI) * 10 / Math.PI));
  }
  assert.ok(tips.size >= 20);
  let blades = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = indices.subarray(i, i + 3).map(k => k * 3);
    if (![a, b, c].some(k => Math.hypot(positions[k], positions[k + 1]) > 54) ||
        ![a, b, c].some(k => Math.hypot(positions[k], positions[k + 1]) < 40)) continue;
    const [x, y, z] = [0, 1, 2].map(j => positions[b + j] - positions[a + j]);
    const [u, v, w] = [0, 1, 2].map(j => positions[c + j] - positions[a + j]);
    const n = [y*w - z*v, z*u - x*w, x*v - y*u];
    const dot = (k, vec) => vec.reduce((sum, value, j) => sum + normals[k + j] * value, 0);
    assert.ok(dot(a, n) + dot(b, n) + dot(c, n) > 0, '叶片绕序与表面法线一致');
    for (const [k, l] of [[a, b], [b, c], [c, a]]) {
      assert.ok(dot(k, normals.subarray(l, l + 3)) >= Math.cos(.25) - 1e-6);
    }
    blades++;
  }
  assert.ok(blades > 1000);
});

test('IPT 控制器的裁剪放样、拉伸和扫掠面达到预览精度', () => {
  const {warning, positions, indices} = part('controller-trims');
  assert.equal(warning, '');
  assert.ok(positions.some((x, i) => i % 3 === 0 && x > 76 && positions[i+1] < -65));
  // 130 号扫掠面上四条共边中点在原始控制网上的垂足及法线（毫米）。
  // 沿法线量到输出网格的距离，避免最近三角形落在相邻斜片上而低估弦高。
  const samples = [
    [[19.904774274, 94.155904246, -7.827607734], [.20036805, -.45530982, -.86749387]],
    [[56.765230056, 102.970253877, -8.170598081], [-.15352599, .66975764, -.72653594]],
    [[30.151096478, 95.988256814, -12.335146754], [-.12308940, .33534851, .93401840]],
    [[53.043308480, 102.707703029, -12.245846570], [-.10468360, .42546939, .89889774]],
  ];
  checkNormalGap(positions, indices, samples);
});

test('IPT 飞行器扭转直纹面沿两条母线之间的对角线满足弦高和转角要求', () => {
  const {positions, indices, normals} = part('vertex-blend');
  // 面 474 的原始三次控制网，分别在末节点区间的 5/16 和 15/16 处取 v=0.5。
  const targets = [new Vector3(-22.455005, 53.5, -27.148383), new Vector3(-23.239035, 53.5, -26.560524)];
  const tri = new Triangle(), near = new Vector3();
  for (const p of targets) {
    let distance = Infinity;
    for (let i = 0; i < indices.length; i += 3) {
      tri.a.fromArray(positions, 3 * indices[i]);
      tri.b.fromArray(positions, 3 * indices[i+1]);
      tri.c.fromArray(positions, 3 * indices[i+2]);
      distance = Math.min(distance, tri.closestPointToPoint(p, near).distanceTo(p));
    }
    assert.ok(distance <= .01, '直纹面内部采样距网格 ' + distance + ' mm');
  }
  // 475 和 683 号面的对称端点，单独检查弦高仍会留下 0.275 rad 的对角线。
  const sides = new Set();
  for (let j = 0; j < indices.length; j++) {
    const k = indices[j] * 3;
    if (Math.abs(Math.abs(positions[k]) - 14.690983) > 1e-5 ||
        positions[k+1] !== 51 || positions[k+2] !== 30 || normals[k+1] < .66) continue;
    for (let l = j - j % 3; l < j - j % 3 + 3; l++) {
      const v = indices[l] * 3;
      if (positions[v+1] <= 51) continue;
      sides.add(Math.sign(positions[k]));
      const dot = normals[k] * normals[v] + normals[k+1] * normals[v+1] + normals[k+2] * normals[v+2];
      assert.ok(dot >= Math.cos(.25) - 1e-6, '直纹面对角线法线转角超限');
    }
  }
  assert.equal(sides.size, 2);
});

test('IPT 飞行器的镜像八边过渡面保留内部采样，长放样和分段圆柱均收敛', () => {
  const {positions, normals, indices, warning} = part('vertex-blend');
  for (const sign of [-1, 1]) {
    // 两个过渡面上同一对称内点，原网格分别有 0.42 和 0.54 rad 的长边。
    const anchor = [sign * 9.468571, -66.404221, 35.986698];
    let incident = 0;
    for (let j = 0; j < indices.length; j++) {
      const k = indices[j] * 3;
      if (Math.abs(positions[k] - anchor[0]) > 1e-5 ||
          !anchor.every((x, i) => Math.abs(positions[k + i] - x) < 1e-5)) continue;
      incident++;
      for (let l = j - j % 3; l < j - j % 3 + 3; l++) {
        const v = indices[l] * 3;
        const dot = normals[k] * normals[v] + normals[k+1] * normals[v+1] + normals[k+2] * normals[v+2];
        assert.ok(dot >= Math.cos(.25) - 1e-6, '过渡面法线转角超限');
      }
    }
    assert.ok(incident >= 3, '保留原件内点及其相邻面片');
  }
  assert.equal(warning, '');
});
