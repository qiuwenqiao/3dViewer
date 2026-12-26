//////////////////////////////////////////////////////////////////////////
//Desc:  用七个原始 3MF 包分别检查隐式体和位移扩展在最终场景中的几何、拾取与颜色。
//Note:  样本保留原包，预期值来自文件中的函数、纹素及构建变换。测试不读取预览图。
import {test, expect} from '@playwright/test';
import {readFileSync} from 'node:fs';

//////////////////////////////////////////////////////////////////////////
//Desc:  经真实浏览器加载、转换和渲染模型，保留实例供测试读取。
//Params: [IN] page 本用例独立的浏览器页面
//        [IN] name tests/fixtures/3mf 下的原始文件名
//Result: 页面内嵌查看器的句柄。导入失败时抛出查看器报告的原因。
async function loadModel(page, name) {
  const bytes = readFileSync(new URL('../fixtures/3mf/' + name, import.meta.url));
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.OV?.Engine));
  return page.evaluateHandle(async ({name, data}) => {
    const engine = window.OV.Engine;
    const host = document.body.appendChild(document.createElement('div'));
    host.style.cssText = 'width:320px;height:320px';
    const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], name);
    return new Promise((resolve, reject) => {
      const view = new engine.EmbeddedViewer(host, {
        projectionMode: engine.ProjectionMode.Orthographic,
        onModelLoaded: () => resolve(view),
        onModelLoadFailed: () => reject(new Error(name + ' ' + host.textContent))
      });
      view.LoadModelFromFileList([file]);
    });
  }, {name, data: bytes.toString('base64')});
}

//////////////////////////////////////////////////////////////////////////
//Desc:  用实际场景网格拾取，验证用户能触及的最外层表面，包含装配变换。
//Params: [IN] view 已加载的查看器句柄
//        [IN] rays 源文件毫米坐标下的 [x,y,z,轴]，轴的绝对值 1、2、3 表示 X、Y、Z，符号表示射线方向
//Result: 每条射线首个交点的轴向坐标，穿过空隙时为 null
async function surfaces(view, rays) {
  return view.evaluate((embedded, rays) => {
    const viewer = embedded.GetViewer();
    const box = viewer.GetBoundingBox(() => true);
    return rays.map(([x, y, z, axis]) => {
      // 查看器将 3MF 的 Z 向上转为 Y 向上，正 Y 在场景中指向负 Z。
      const origin = box.min.clone().set(x, z, -y);
      const direction = origin.clone().set(0, 0, 0);
      const component = Math.abs(axis) - 1;
      direction.setComponent([0, 2, 1][component], Math.sign(axis) * (component === 1 ? -1 : 1));
      const hits = [];
      viewer.mainModel.EnumerateMeshes(mesh => {
        mesh.raycast({ray: {origin, direction}, near: 0, far: Infinity}, hits);
      });
      const p = hits.sort((a, b) => a.distance - b.distance)[0]?.point;
      return p ? [p.x, -p.z, p.y][component] : null;
    });
  }, rays);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  统计每个零件的开边及多面共边，识别台阶或相邻基面细分不一致导致的裂缝。
//Params: [IN] view 已加载的查看器句柄
//Result: 每个网格中仅一面使用、超过两面使用的边数
async function edgeCounts(view) {
  return view.evaluate(embedded => {
    const model = embedded.GetModel();
    return Array.from({length: model.MeshCount()}, (_, i) => {
      const {edges} = window.OV.Engine.GetTopology(model.GetMesh(i));
      return [edges.filter(e => e.triangles.length === 1).length, edges.filter(e => e.triangles.length > 2).length];
    });
  });
}

test('3MF 038 散热器保留中心孔、167 重周期结构、径向体颜色和曲面拾取', async ({page}) => {
  const errors = [];
  page.on('console', msg => {
    if (msg.type() === 'error' && /shader|webgl/i.test(msg.text())) errors.push(msg.text());
  });
  const view = await loadModel(page, '038_lib3mf_RadialRadiator.3mf');
  const {size, colors} = await view.evaluate(embedded => {
    const viewer = embedded.GetViewer();
    const box = viewer.GetBoundingBox(() => true);
    const mesh = embedded.GetModel().GetMesh(0);
    // 取实际三角面引用的顶点色，沿距散热器中心 30 和 140 mm 的球壳各取最近一点。
    const colors = [30, 140].map(radius => {
      let delta = Infinity, color;
      for (let i = 0; i < mesh.TriangleCount(); ++i) {
        const tri = mesh.GetTriangle(i);
        const p = mesh.GetVertex(tri.v0);
        const d = Math.abs(Math.hypot(p.x - 200, p.y - 200, p.z - 52.8) - radius);
        if (d < delta) {
          delta = d;
          color = mesh.GetVertexColor(tri.c0);
        }
      }
      return [color.r, color.g, color.b];
    });
    return {size: box.getSize(box.min.clone()).toArray(), colors};
  });
  // 包围盒取自采样面，横向允许一格误差，不能把求值域或光栅化入口盒当成实体。
  expect(size[1]).toBeCloseTo(100, 3);
  for (const width of [size[0], size[2]]) expect(Math.abs(width - 300)).toBeLessThan(400 / 112);
  // colormap_hot 输出线性 RGB，转成 sRGB 后分别是暗红色和浅黄绿色。
  [[97, 0, 0], [197, 205, 163]].forEach((rgb, i) => {
    rgb.forEach((value, channel) => expect(Math.abs(colors[i][channel] - value)).toBeLessThanOrEqual(1));
  });
  // 半径 30π 处，角度为 0 和一个整周期时顶面有实体，四分之一周期时整列为空。
  const rays = [0, 0.25, 1].map(turn => {
    const angle = turn * 2 * Math.PI / 167;
    return [200 + 30 * Math.PI * Math.sin(angle), 200 + 30 * Math.PI * Math.cos(angle), 120, -3];
  });
  const [hole, wall, inner, top, gap, repeat] = await surfaces(view, [
    [200, 200, 120, -3], [222, 200, 120, -3], [200, 200, 52.8, 1], ...rays
  ]);
  expect(hole).toBeNull();
  expect(inner).toBeCloseTo(220, 3);
  expect(wall).toBeCloseTo(102.8, 3);
  expect(top).toBeCloseTo(102.8, 3);
  expect(gap).toBeNull();
  expect(repeat).toBeCloseTo(top, 3);
  expect(errors).toEqual([]);
});

test('3MF 039 三个轴向孔均露出内球，外笼保留平面和球形裁角', async ({page}) => {
  const view = await loadModel(page, '039_lib3mf_SphereInACage.3mf');
  // 函数中心 (100,99.99,50) 叠加构建平移。穿过孔心和偏心 12 mm 处应先碰到半径 20 的内球。
  const center = [84.7214, 96.07452, 50];
  for (let axis = 0; axis < 3; ++axis) {
    const rays = [[0, 0], [12, 0], [22, 0], [18, 18]].map(([u, v]) => {
      const p = [...center];
      p[axis] += 40;
      p[(axis + 1) % 3] += u;
      p[(axis + 2) % 3] += v;
      return [...p, -axis - 1];
    });
    const hits = await surfaces(view, rays);
    // 外笼边长 50，角部受半径 35 的球面裁切，容差覆盖等值面三角化误差。
    const offsets = [20, 16, 25, Math.sqrt(35 ** 2 - 2 * 18 ** 2)];
    offsets.forEach((offset, i) => expect(hits[i]).toBeCloseTo(center[axis] + offset, 1));
  }
});

//////////////////////////////////////////////////////////////////////////
//Desc:  在相距 30 mm 的两块基板上按相同相对位置从上方拾取。
//Params: [IN] view 已加载的查看器句柄
//        [IN] points 板面内归一化的水平、纵向位置，均从左下角起算
//        [IN] expected 左右板的预期表面 Z 坐标，单位为毫米
async function expectPlateHeights(view, points, expected) {
  const rays = [36, 66].flatMap(x => points.map(([u, v]) => [x + 25 * u, 36 + 25 * v, 60, -3]));
  const heights = await surfaces(view, rays);
  // 坐标轴旋转、拾取及浮点顶点缓冲均会产生尾数误差。
  expect(heights).toEqual(expected.flat().map(z => expect.closeTo(z, 4)));
}

test('3MF 054 蓝通道凸字随两组 UV 改变位置和形状', async ({page}) => {
  const view = await loadModel(page, '054_testsuites_P_DPX_3208_07.3mf');
  // 左板第一点在蓝字上，第二点在字孔内。右板使用压缩且倾斜的 UV，第三、四点分别落在两片三角形的凸字上。
  await expectPlateHeights(view,
    [[0.115, 0.155], [0.185, 0.155], [0.41, 0.425], [0.675, 0.31], [0.115, 0.795]],
    [[45, 41, 41, 41, 41], [41, 41, 45, 45, 41]]);
  expect(await edgeCounts(view)).toEqual([[0, 0], [0, 0]]);
});

test('3MF 055 红通道凸字在零偏移和省略偏移时等高且位置一致', async ({page}) => {
  const view = await loadModel(page, '055_testsuites_P_DPX_3206_01.3mf');
  // 两个红字笔画均凸起 1 mm，蓝、绿通道对应位置仍是 5 mm 厚的基板。
  await expectPlateHeights(view,
    [[0.115, 0.795], [0.32, 0.72], [0.115, 0.155], [0.41, 0.425]],
    [[42, 42, 41, 41], [42, 42, 41, 41]]);
  expect(await edgeCounts(view)).toEqual([[0, 0], [0, 0]]);
});

test('3MF 056 仅指定墙面和顶面沿不同法向位移，并应用 0.3 倍构建缩放', async ({page}) => {
  const view = await loadModel(page, '056_testsuites_P_DPX_3218_01.3mf');
  // 两个局部采样点分别对应纹理坐标 (0.655,0.37)、(0.805,0.37)，红通道值为 224、112。
  const [wall, lid, flatLid, roof] = await surfaces(view, [
    [46.128034, 30, 44.576544, 2], [69.31811, 43.44865, 75, -3],
    [76, 43, 75, -3], [48, 44, 75, -3]
  ]);
  expect(wall).toBeCloseTo(36 - 0.3 * 3 * 224 / 255, 4);
  expect(lid).toBeCloseTo(66 + 0.3 * 3 * 112 / 255, 4);
  expect(flatLid).toBeCloseTo(66, 4);
  expect(roof).toBeCloseTo(36 + 0.3 * 82.86516, 4);
  // 原纹理的对角高点和边界台阶各自形成线接触，没有开边或多余内部侧壁。
  expect(await edgeCounts(view)).toEqual([[0, 2], [0, 2]]);
});

test('3MF 057 自动和默认过滤均生成线性斜坡及 10 毫米平顶', async ({page}) => {
  const view = await loadModel(page, '057_testsuites_P_DPX_3200_14.3mf');
  // 6×6 图像中央 2×2 为白色，经过纹素中心之间的中点时应达到半高。
  await expectPlateHeights(view,
    [[0.1, 0.5], [1 / 3, 0.5], [0.5, 0.5], [0.5, 2 / 3], [0.9, 0.5]],
    [[41, 46, 51, 46, 41], [41, 46, 51, 46, 41]]);
  expect(await edgeCounts(view)).toEqual([[0, 0], [0, 0]]);
});

test('3MF 060 跨部件引用根目录位移图，起伏高度、插值与周边封闭正确', async ({page}) => {
  const view = await loadModel(page, '060_testsuites_P_DPX_3224_01_production.3mf');
  const bounds = await view.evaluate(embedded => window.OV.Engine.GetBoundingBox(embedded.GetModel()));
  expect(bounds.min).toMatchObject({x: 36, y: 36, z: 36});
  expect(bounds.max.x).toBeCloseTo(61, 5);
  expect(bounds.max.y).toBeCloseTo(61, 5);
  expect(bounds.max.z).toBeCloseTo(41 + 4 * 225 / 255, 5);
  // fine1.png 从左下计数的 (6,10)、(7,10) 分别为 189 和 201，边中点应插值为 195。
  const rays = [[6.5, 10.5], [7, 10.5], [7.5, 10.5], [48.5, 42.5], [56.5, 60.5]]
    .map(([x, y]) => [36 + 25 * x / 79, 36 + 25 * y / 76, 60, -3]);
  const heights = await surfaces(view, rays);
  [189, 195, 201, 88, 113].forEach((value, i) => expect(heights[i]).toBeCloseTo(41 + 4 * value / 255, 4));
  expect(await edgeCounts(view)).toEqual([[0, 0]]);
});
