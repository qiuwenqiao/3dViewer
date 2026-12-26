//////////////////////////////////////////////////////////////////////////
//Desc:  用真实 OCCT 工作线程核验 IGES 的可见面、独立线点、装配和曲面网格。
import {readFileSync} from 'node:fs';
import {test, expect} from '@playwright/test';

//////////////////////////////////////////////////////////////////////////
//Desc:  构造保留固定列宽、目录状态及参数指针的小型 IGES 文件。
//Params: [IN] entries 各实体的参数记录及可选的状态、颜色、变换和形式号
//Result: 以英寸为单位的 IGES 文本
function iges(entries) {
  const records = ['Regression'.padEnd(72) + 'S      1',
    ',,4Htest,5Ha.igs,4Htest,4Htest,32,38,6,308,15,4Htest,1.,1,4HINCH,'.padEnd(72) + 'G      1',
    '1,1.,13H230208.094217,1.E-6,1000.,,,11,0;'.padEnd(72) + 'G      2'];
  const params = [];
  const field = n => String(n).padStart(8);
  entries.forEach(([raw, status = 0, color = 0, transform = 0, form = 0, level = 0], i) => {
    const type = raw.split(',')[0], id = i * 2 + 1;
    const chunks = raw.match(/.{1,64}/g);
    records.push([type, params.length + 1, 0, 0, level, 0, transform, 0, status].map(field).join('') + 'D' + String(id).padStart(7));
    records.push([type, 0, color, chunks.length, form, 0, 0, '', 0].map(field).join('') + 'D' + String(id + 1).padStart(7));
    for (const chunk of chunks) params.push(chunk.padEnd(64) + field(id) + 'P' + String(params.length + 1).padStart(7));
  });
  const end = ('S      1G      2D' + String(entries.length * 2).padStart(7) + 'P' + String(params.length).padStart(7)).padEnd(72);
  return [...records, ...params, end + 'T      1', ''].join('\n');
}

//////////////////////////////////////////////////////////////////////////
//Desc:  读取导入后可量测的模型几何，导入超时时主动终止当前测试的工作线程。
//Params: [IN] page 浏览器页面
//        [IN] text 原始 IGES 文本
//Result: 表面积、三角形、点线坐标和材质
async function inspect(page, text) {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  return page.evaluate(async source => {
    const engine = window.OV.Engine, importer = new engine.ImporterOcct();
    let timer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('IGES 导入超时')), 20000);
        importer.Import('part.iges', 'iges', new TextEncoder().encode(source).buffer, {
          getDefaultMaterialColor: () => new engine.RGBColor(200, 200, 200),
          getDefaultLineMaterialColor: () => new engine.RGBColor(0, 0, 0),
          onSuccess: resolve, onError: () => reject(new Error(importer.GetErrorMessage())), onComplete: () => {},
        });
      });
      const model = importer.GetModel(), lines = [], colors = [], vertices = [];
      for (let i = 0; i < model.MeshCount(); ++i) {
        const mesh = model.GetMesh(i);
        for (let j = 0; j < mesh.LineCount(); j++) lines.push(mesh.GetLine(j).vertices.map(k => mesh.GetVertex(k)));
        for (let j = 0; j < mesh.VertexCount(); j++) vertices.push(mesh.GetVertex(j));
      }
      for (let i = 0; i < model.MaterialCount(); ++i) {
        const {r, g, b} = model.GetMaterial(i).color;
        colors.push([r, g, b]);
      }
      const root = await new Promise(resolve => {
        engine.ConvertModelToThreeObject(model, new engine.ModelToThreeConversionParams(), new engine.ModelToThreeConversionOutput(), {
          onTextureLoaded: () => {}, onModelLoaded: resolve,
        });
      });
      const order = {};
      root.traverse(obj => {
        if (!obj.isMesh) return;
        const material = Array.isArray(obj.material) ? obj.material[0] : obj.material;
        order[material.color.getHexString()] = obj.renderOrder;
      });
      return {area: engine.CalculateSurfaceArea(model), triangles: model.TriangleCount(), points: model.PointCount(), lines, colors, vertices, order};
    } finally {
      clearTimeout(timer);
      importer.Clear();
    }
  }, text);
}

const patch = '128,1,1,1,1,0,0,1,0,0,0,0,1,1,0,0,1,1,1,1,1,1,0,0,0,10,0,0,0,10,0,10,10,0,0,1,0,1;';

test('不同层的重合面保留两份几何，主层的颜色不受材质创建顺序影响', async ({page}) => {
  const surfaces = [[patch, 0, 1, 0, 0, 101], [patch, 0, 2, 0, 0, 230]];
  for (const entries of [surfaces, [...surfaces].reverse()]) {
    const m = await inspect(page, iges(entries));
    expect(m.triangles).toBe(4);
    expect(m.order['000000']).toBeGreaterThan(m.order.ff0000);
  }
});

test('混合模型保留独立线点，隐藏曲面不遮挡同位置的可见面', async ({page}) => {
  const m = await inspect(page, iges([[patch, 0, 1], [patch, '01000000', 6], ['110,0,0,1,1,0,1;', 0, 2],
    ['116,1,2,3;'], ['110,0,0,0,0,1,0;', '01010500']]));
  expect(m.triangles).toBe(2);
  expect(m.colors).not.toContainEqual([255, 0, 255]);
  expect(m.colors).toContainEqual([255, 0, 0]);
  expect(m.lines).toHaveLength(1);
  expect(m.points).toBe(1);
});

test('英寸子图的复合曲线只绘制一次，保留镜像、平移、圆弧和样条', async ({page}) => {
  const m = await inspect(page, iges([
    ['124,0,-1,0,4,-1,0,0,9,0,0,1,0;', 0, 0, 0, 1],
    ['110,0,0,0,1,0,0;', '00010000'], ['100,0,0,0,1,0,0,1;', '00010000'],
    ['126,2,2,1,0,0,0,0,0,0,1,1,1,1,0.5,1,0,1,0,1,1,0,1,0,0,0,1,0,0,1;', '00010000'],
    ['102,3,3,5,7;', '00010000'], ['308,0,3HA,B,1,9;', '00000200'], ['408,11,0,0,0,1;', 0, 0, 1],
  ]));
  expect(m.lines).toHaveLength(3);
  expect(m.lines[0][1].y).toBeCloseTo(8 * 25.4);
  expect(m.lines[1].at(-1).x).toBeCloseTo(3 * 25.4);
  expect(m.lines[2].some(p => Math.abs(p.x - (4 - 2/3) * 25.4) < 0.01)).toBe(true);
});

test('构造直线保留文件给出的有限段，平面边界不再作为独立曲线绘制', async ({page}) => {
  const m = await inspect(page, iges([
    ['100,0,0,0,1,0,1,0;'], ['108,0,0,1,0,1,0,0,0,0;', 0, 0, 0, 1],
    ['110,0,-1,0,1,1,0;', '00000600', 0, 0, 1], ['110,2,-1,0,3,1,0;', '00000600', 0, 0, 2],
  ]));
  expect(m.lines).toHaveLength(2);
  expect(m.lines[1][1].x).toBeCloseTo(3 * 25.4);
});

test('子图实例的插入点在父坐标系给出，不随局部旋转和缩放移动', async ({page}) => {
  const m = await inspect(page, iges([
    ['110,0,0,0,2,1.5,0;', '00010000'], ['308,0,4Hpart,1,1;', '00000200'],
    ['124,-1,0,0,0,0,-1,0,0,0,0,1,0;'], ['408,3,12,7,0,2;', 0, 0, 5],
  ]));
  expect(m.lines[0][0].x).toBeCloseTo(12 * 25.4);
  expect(m.lines[0][1].y).toBeCloseTo(4 * 25.4);
});

test('混合实体装配中的独立有界面仍可量测', async ({page}) => {
  const m = await inspect(page, iges([['158,10,0,0,0;'], [patch], ['184,2,1,3,0,0;']]));
  expect(m.area).toBeCloseTo(254 * 254);
});

test('空名称的子图实例保留原来的六个三角形', async ({page}) => {
  const m = await inspect(page, readFileSync(new URL('../fixtures/subfigure.igs', import.meta.url), 'utf8'));
  expect(m.triangles).toBe(6);
});

test('隐藏的无限平面不降低支架圆头精度', async ({page}) => {
  const m = await inspect(page, readFileSync(new URL('../fixtures/bracket.igs', import.meta.url), 'utf8'));
  const nose = m.vertices.filter(p => Math.abs(p.x - 30) < 0.01);
  expect(Math.min(...nose.map(p => p.y))).toBeCloseTo(72.35, 0);
  expect(Math.max(...nose.map(p => p.y))).toBeCloseTo(127.65, 0);
});

test('长螺旋剪裁曲面在导入期限内保留两侧和端面', async ({page}) => {
  const m = await inspect(page, readFileSync(new URL('../fixtures/spring.igs', import.meta.url), 'utf8'));
  // FreeCAD 对原始 BRep 的积分面积，漏掉一侧时包围盒仍基本不变。
  expect(Math.abs(m.area - 12000.345)).toBeLessThan(120);
});
