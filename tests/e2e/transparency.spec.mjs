//////////////////////////////////////////////////////////////////////////
//Desc:  核对多格式半透明面的实际绘制顺序、背景混合空间和切换模型后的渲染状态。
import {test, expect} from '@playwright/test';

//////////////////////////////////////////////////////////////////////////
//Desc:  将 245 号开关的红色前后壁和中间灰层缩减为三张平行三角面。
//Params: [IN] ext 文件格式
//Result: 主文件和配套材质的字节数组
function layers(ext) {
  const faces = [2, -2, 0].map(z => [-1,-1,z, 1,-1,z, 0,1,z]);
  if (ext === 'ply') {
    const ply = ['ply', 'format ascii 1.0', 'element vertex 9', 'property float x', 'property float y',
      'property float z', 'property uchar red', 'property uchar green', 'property uchar blue',
      'property uchar alpha', 'element face 3', 'property list uchar int vertex_indices', 'end_header',
      ...faces.flatMap((face, i) => [0, 3, 6].map(j =>
        face.slice(j, j + 3).join(' ') + (i === 2 ? ' 156 156 156 32' : ' 222 0 0 32'))),
      '3 0 1 2', '3 3 4 5', '3 6 7 8'];
    return {'wall.ply': [...Buffer.from(ply.join('\n'))]};
  }
  if (ext === 'stl') {
    const data = Buffer.alloc(84 + faces.length * 50);
    data.write('COLOR=');
    data.set([226, 32, 32, 32], 6);
    data.writeUInt32LE(faces.length, 80);
    faces.forEach((face, i) => {
      face.forEach((v, j) => data.writeFloatLE(v, 96 + i * 50 + j * 4));
      data.writeUInt16LE(i === 2 ? 0x4e73 : 27, 132 + i * 50);
    });
    return {'wall.stl': [...data]};
  }
  if (ext === 'obj') {
    const obj = ['mtllib wall.mtl', ...faces.flatMap((face, i) => [
      ...[0, 3, 6].map(j => 'v ' + face.slice(j, j + 3).join(' ')),
      'usemtl ' + (i === 2 ? 'grey' : 'red'), 'f -3 -2 -1',
    ])];
    const mtl = 'newmtl red\nKd 1 0 0\nd 0.5\nnewmtl grey\nKd 0.5 0.5 0.5\nd 0.5\n';
    return {'wall.obj': [...Buffer.from(obj.join('\n'))], 'wall.mtl': [...Buffer.from(mtl)]};
  }
  const bin = Buffer.from(new Float32Array(faces.flat()).buffer);
  const gltf = {
    asset: {version: '2.0'}, scenes: [{nodes: [0]}], nodes: [{mesh: 0}],
    meshes: [{primitives: [0, 1].map(i => ({attributes: {POSITION: i}, material: i}))}],
    materials: [[1,0,0], [0.5,0.5,0.5]].map(rgb => ({
      alphaMode: 'BLEND', doubleSided: true, pbrMetallicRoughness: {baseColorFactor: [...rgb, 0.5]},
    })),
    accessors: [6, 3].map((count, i) => ({bufferView: 0, byteOffset: i * 72, componentType: 5126, count, type: 'VEC3'})),
    bufferViews: [{buffer: 0, byteLength: bin.length}],
    buffers: [{byteLength: bin.length, uri: 'data:application/octet-stream;base64,' + bin.toString('base64')}],
  };
  return {'wall.gltf': [...Buffer.from(JSON.stringify(gltf))]};
}

for (const ext of ['stl', 'obj', 'gltf', 'ply']) {
  test(ext + ' 同色前后壁之间的半透明面按相机深度绘制，背景在线性空间混合', async ({page}) => {
    await page.goto('/3d/website/index.html');
    await page.waitForFunction(() => Boolean(window.modelViewerTest));
    const result = await page.evaluate(async data => {
      const [main, ...extraFiles] = Object.entries(data).map(([name, bytes]) => new File([new Uint8Array(bytes)], name));
      await window.modelViewer.openFile(main, main.name, {extraFiles});
      const prototype = window.OV.Engine.Viewer.prototype;
      const render = prototype.Render;
      const draws = [];
      // 直接记录送入 WebGL 的面和混合背景，不依赖截图或离线比图结果。
      prototype.Render = function () {
        const renderer = this.renderer, direct = renderer.renderBufferDirect;
        const order = [];
        let background, buffer;
        renderer.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
          // 双面材质会分背面和正面绘制，排除 BackSide，避免重复统计每层的三角形。
          if (object.isMesh && material.transparent && material.side !== 1) {
            const pos = geometry.attributes.position;
            for (let j = group.start; j < group.start + group.count; j += 3) {
              order.push(pos.getZ(geometry.index ? geometry.index.getX(j) : j));
            }
            background = renderer.getClearColor(material.color.clone()).r;
            const target = renderer.getRenderTarget();
            if (target) buffer = [target.width, target.height, target.texture.colorSpace, renderer.getClearAlpha()];
          }
          return direct.apply(this, arguments);
        };
        try {
          render.call(this);
          if (order.length) draws.push({order, background, buffer, canvas: renderer.getRenderTarget() === null});
        } finally {
          renderer.renderBufferDirect = direct;
        }
      };
      try {
        return [1, -1].map(sign => {
          window.modelViewerTest.setOrthographicView({
            center: [0,0,0], right: [sign,0,0], up: [0,1,0], unit: 0.01, size: sign > 0 ? [512,512] : [480,360],
            background: [128,128,128,sign > 0 ? 255 : 0], unlit: sign < 0,
          });
          return draws.at(-1);
        });
      } finally {
        prototype.Render = render;
      }
    }, layers(ext));
    expect(result.map(r => r.order)).toEqual([[-2, 0, 2], [2, 0, -2]]);
    expect(result.map(r => r.buffer)).toEqual([[512, 512, 'srgb', 1], [480, 360, 'srgb', 0]]);
    for (const draw of result) {
      expect(draw.background).toBeCloseTo(0.21586, 4);
      expect(draw.canvas).toBe(true);
    }
  });
}
