//////////////////////////////////////////////////////////////////////////
//Desc:  在浏览器中导入最小 3MF 包，核对装配坐标、面数、贴图及材质。
import {test, expect} from '@playwright/test';
import {zipSync, strToU8} from 'fflate';

const face = '<triangle v1="0" v2="1" v3="2"';
const build = '<item objectid="1"/>';
const texture = '<m:texture2d id="3" path="textures/p.png" contenttype="image/png"/>' +
  '<m:texture2dgroup id="4" texid="3"><m:tex2coord u="0" v="0"/><m:tex2coord u="1" v="0"/><m:tex2coord u="0" v="1"/></m:texture2dgroup>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8BQDwAEgAF/i6WQ3wAAAABJRU5ErkJggg==', 'base64');

//////////////////////////////////////////////////////////////////////////
//Desc:  创建含构建清单的部件。
//Params: [IN] resources 资源 XML
//        [IN] items 构建项 XML
//Result: 模型部件内容
function part(resources, items = build) {
  return `<model unit="inch" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
    xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02">
    <resources>${resources}</resources><build>${items}</build></model>`;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  创建顶点位置可区分的测试网格。
//Params: [IN] triangles 三角形定义
//        [IN] x 第二个顶点的横坐标
//        [IN] attrs 对象默认属性
//Result: 对象 XML
function object(triangles = face + '/>', x = 2, attrs = '') {
  return `<object id="1" ${attrs}><mesh><vertices>
    <vertex x="0" y="0" z="0"/><vertex x="${x}" y="0" z="0"/><vertex x="0" y="3" z="0"/>
    </vertices><triangles>${triangles}</triangles></mesh></object>`;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  导入内存包并读取模型实际使用的几何和材质。
//Params: [IN] page 浏览器页面
//        [IN] xml 主模型内容
//        [IN] files 其他部件
//        [IN] root 根关系目标
//Result: 面数、坐标、材质与纹理索引
async function inspect(page, xml, files = {}, root = '3D/main.model') {
  const entries = {
    '_rels/.rels': `<Relationships><Relationship Target="/${root}" Id="r" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`,
    [root]: xml, ...files
  };
  const data = zipSync(Object.fromEntries(Object.entries(entries).map(([key, value]) =>
    [key, typeof value === 'string' ? strToU8(value) : value])));
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.OV?.Engine));
  return page.evaluate(async bytes => {
    const engine = window.OV.Engine;
    const importer = new engine.ImporterThree3mf();
    await new Promise((resolve, reject) => importer.Import('test.3mf', '3mf', new Uint8Array(bytes).buffer, {
      getDefaultMaterialColor: () => new engine.RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new engine.RGBColor(0, 0, 0),
      getFileBuffer: () => null, onSuccess: resolve,
      onError: () => reject(new Error(importer.GetErrorMessage())), onComplete: () => {}
    }));
    const model = importer.GetModel();
    const box = engine.GetBoundingBox(model);
    const faces = [];
    model.EnumerateMeshInstances(instance => {
      const mesh = instance.mesh;
      for (let i = 0; i < mesh.TriangleCount(); i++) {
        const tri = mesh.GetTriangle(i);
        const mat = model.GetMaterial(tri.mat);
        faces.push({
          color: mat.color, opacity: mat.opacity, transparent: mat.transparent, specular: mat.specular,
          metal: mat.metalness, roughness: mat.roughness,
          map: mat.diffuseMap?.buffer.byteLength, uv: tri.HasTextureUVs() && mesh.GetTextureUV(tri.u1),
          uv1: tri.HasTextureUV1s() && mesh.GetTextureUV1(tri.u11),
          colors: tri.HasVertexColors() && [tri.c0, tri.c1, tri.c2].map(c => mesh.GetVertexColor(c)),
          alpha: tri.HasVertexColors() && [tri.c0, tri.c1, tri.c2].map(c => mesh.GetVertexColorAlpha(c))
        });
      }
    });
    let textures = 0;
    if (faces.some(f => f.map)) {
      // 独立坐标通道必须能被真正的 WebGL 程序采样，仅检查导入索引无法发现编译错误。
      const file = new File([new Uint8Array(bytes)], 'test.3mf');
      await window.modelViewer.openFile(file, file.name, {extraFiles: []});
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      textures = window.modelViewerTest.getViewMetrics().textures;
    }
    return {faces, encrypted: model.hasEncryptedParts, min: box.min, max: box.max, unit: model.GetUnit(), textures};
  }, Array.from(data));
}

test('根关系选择主模型，组件和构建项跨目录引用的同号零件分别加载', async ({page}) => {
  const xml = part('<object id="2"><components><component p:path="More/a.model" objectid="1"/></components></object>',
    '<item objectid="2"/><item p:path="/More/b.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 10 0 0"/>');
  const r = await inspect(page, xml, {'More/a.model': part(object()), 'More/b.model': part(object(undefined, 7)),
    '3D/unused.model': part(object(undefined, 50))}, 'root.model');
  expect(r.faces).toHaveLength(2);
  expect(r.max.x).toBe(17);
  expect(r.unit).toBe(4);
});

test('同目录多模型按关系选根，保留多空格平移和嵌套错切', async ({page}) => {
  const xml = part(object() + '<object id="2"><components><component objectid="1" transform="1 0 0 0 0.5 1 0 0 1 0 0 0"/></components></object>',
    '<item objectid="2" transform=" 1 0 0 0 1 0 0 0 1  40 140 50 "/>');
  const r = await inspect(page, xml, {'3D/other.model': part(object())});
  expect(r.min).toEqual({x:40, y:140, z:50});
  expect(r.max).toEqual({x:42, y:141.5, z:53});
});

test('跨部件相同对象号互不覆盖', async ({page}) => {
  const xml = part('', '<item p:path="/3D/Objects/a.model" objectid="1"/><item p:path="/3D/Objects/b.model" objectid="1"/>');
  const r = await inspect(page, xml, {'3D/Objects/a.model': part(object(undefined, 7)), '3D/Objects/b.model': part(object())});
  expect(r.faces).toHaveLength(2);
  expect(r.max.x).toBe(7);
});

test('构建项连续空白不产生无效坐标', async ({page}) => {
  const r = await inspect(page, part(object(), '<item objectid="1" transform="1 0 0 0 1 0 0 0 1 40 110  50"/>'));
  expect(r.min).toEqual({x:40, y:110, z:50});
});

test('默认面和指定材质面各绘制一次，未知外观仍保留三角形', async ({page}) => {
  const r = await inspect(page, part('<basematerials id="2"><base name="red" displaycolor="#FF000050"/></basematerials>' +
    object(face + ' pid="2" p1="0"/>' + face + '/>' + face + ' pid="99" p1="0"/>')));
  expect(r.faces).toHaveLength(3);
  expect(r.faces.filter(f => f.color.r === 255)).toHaveLength(1);
  expect(r.faces[0].transparent).toBe(true);
  expect(r.faces[0].opacity).toBeCloseTo(80 / 255);
});

test('复合材料按索引与归一化权重逐顶点混色', async ({page}) => {
  const r = await inspect(page, part('<basematerials id="2"><base name="blue" displaycolor="#0000FF"/><base name="red" displaycolor="#FF0000"/></basematerials>' +
    '<m:compositematerials id="3" matid="2" matindices="1 0"><m:composite values="0.6 0.2"/><m:composite values="0 0"/></m:compositematerials>' +
    object(face + ' pid="3" p1="0" p2="1"/>')));
  expect(r.faces[0].colors).toEqual([{r:191,g:0,b:64}, {r:128,g:0,b:128}, {r:191,g:0,b:64}]);
});

test('金属显示属性兼容未声明前缀，缺少对应索引仍保留基材', async ({page}) => {
  const r = await inspect(page, part('<basematerials id="2"><base name="metal" displaycolor="#C0C0C0" displaypropertiesid="9"/><base name="red" displaycolor="#FF0000" displaypropertiesid="9"/></basematerials>' +
    '<m:pbmetallicdisplayproperties id="9"><ms:pbmetallic metallicness="1" roughness="0.2"/></m:pbmetallicdisplayproperties>' +
    object(face + ' pid="2" p1="0"/>' + face + ' pid="2" p1="1"/>')));
  expect(r.faces[0]).toMatchObject({metal:1, roughness:0.2});
  expect(r.faces[1].color.r).toBe(255);
});

test('相对关系和小写纹理目录保留原图与 UV', async ({page}) => {
  const r = await inspect(page, part(texture + object(face + ' pid="4" p1="0" p2="1" p3="2"/>')), {
    '3D/textures/P.png': png,
    '3D/_rels/main.model.rels': '<Relationships><Relationship Target="textures/P.png" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dtexture" Id="t"/></Relationships>'
  });
  expect(r.faces[0].map).toBe(png.length);
  expect(r.textures).toBeGreaterThanOrEqual(1);
  expect(r.faces[0].uv).toEqual({x:1,y:0});
});

test('多属性面保留独立贴图坐标及渐变透明色', async ({page}) => {
  const r = await inspect(page, part(texture + texture.replace('id="3"', 'id="5"').replace('id="4"', 'id="6"').replace('texid="3"', 'texid="5"') +
    '<m:colorgroup id="2"><m:color color="#0000FF00"/><m:color color="#FF000050"/></m:colorgroup>' +
    '<m:multiproperties id="7" pids="4 2 6" blendmethods="mix multiply"><m:multi pindices="0 0 1"/><m:multi pindices="1 1 2"/></m:multiproperties>' +
    object(face + ' pid="7" p1="0" p2="1"/>')), {'3D/textures/p.png':png});
  expect(r.faces[0].map).toBe(png.length);
  expect(r.textures).toBeGreaterThanOrEqual(2);
  expect(r.faces[0].uv1).toEqual({x:0,y:1});
  expect(r.faces[0].alpha).toEqual([0,80/255,0]);
});

test('多属性覆盖层的透明区域露出基材，乘法叠层不会将基材一同抹去', async ({page}) => {
  const r = await inspect(page, part(texture +
    '<basematerials id="2"><base name="green" displaycolor="#14640AFF"/></basematerials>' +
    '<m:colorgroup id="5"><m:color color="#14C80A00"/></m:colorgroup>' +
    '<m:multiproperties id="7" pids="2 5 4" blendmethods="multiply multiply"><m:multi pindices="0 0 0"/></m:multiproperties>' +
    object(face + ' pid="7" p1="0"/>')), {'3D/textures/p.png':png});
  expect(r.faces[0]).toMatchObject({color:{r:20,g:100,b:10}, transparent:false, opacity:1});
  expect(r.textures).toBeGreaterThanOrEqual(1);
});

test('多属性首层为颜色时作为不透明底色，上层贴图按默认 mix 覆盖', async ({page}) => {
  const r = await inspect(page, part(texture +
    '<m:colorgroup id="2"><m:color color="#FF00000F"/></m:colorgroup>' +
    '<m:multiproperties id="7" pids="2 4"><m:multi pindices="0 0"/></m:multiproperties>' +
    object(face + ' pid="7" p1="0"/>')), {'3D/textures/p.png':png});
  expect(r.faces[0].transparent).toBe(false);
});

test('纯色表面不额外叠加正视镜面高光，半透明色生效', async ({page}) => {
  const r = await inspect(page, part('<m:colorgroup id="2"><m:color color="#F6F6F3FF"/><m:color color="#A349A450"/></m:colorgroup>' +
    object(face + ' pid="2" p1="0"/>' + face + ' pid="2" p1="1"/>')));
  expect(r.faces[0].specular).toEqual({r:0,g:0,b:0});
  expect(r.faces[1].transparent).toBe(true);
  expect(r.faces[1].opacity).toBeCloseTo(80/255);
});

test('整个模型仅使用零 Alpha 颜色时仍可见', async ({page}) => {
  const r = await inspect(page, part('<basematerials id="2"><base name="old" displaycolor="#CAD1EE00"/></basematerials>' +
    object(undefined, 2, 'pid="2" pindex="0"')));
  expect(r.faces[0]).toMatchObject({opacity:1, transparent:false, color:{r:202,g:209,b:238}});
});

test('梁格显示资源按 representationmesh 引用并继承构建变换', async ({page}) => {
  const xml = part(object() + '<object id="2"><mesh><vertices/><triangles/><beamlattice representationmesh="1"/></mesh></object>',
    '<item objectid="2" transform="1 0 0 0 1 0 0 0 1 4 0 0"/>');
  const r = await inspect(page, xml);
  expect(r.faces).toHaveLength(1);
  expect(r.min.x).toBe(4);
  expect(r.max.x).toBe(6);
});

test('混合加密包只显示清单中可读的明文部件', async ({page}) => {
  const xml = part(object(), '<item p:path="/secret.model" objectid="1"/>' + build);
  const r = await inspect(page, xml, {
    'secret.model': new Uint8Array([37, 51, 77, 99, 70]),
    '3D/_rels/main.model.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile" Target="/secret.model"/></Relationships>'
  });
  expect(r.faces).toHaveLength(1);
  expect(r.max.x).toBe(2);
  expect(r.encrypted).toBe(true);
});

for (const [operation, min, max] of [['intersection', 1, 2], ['union', 0, 3]]) {
  test('3MF 布尔运算保留操作数变换与结果边界 ' + operation, async ({page}) => {
    const tetra = '<object id="1"><mesh><vertices><vertex x="0" y="0" z="0"/><vertex x="2" y="0" z="0"/>' +
      '<vertex x="0" y="2" z="0"/><vertex x="0" y="0" z="2"/></vertices><triangles>' +
      [[0,2,1],[0,1,3],[0,3,2],[1,2,3]].map(([a,b,c]) => '<triangle v1="'+a+'" v2="'+b+'" v3="'+c+'"/>').join('') +
      '</triangles></mesh></object>';
    const xml = part(tetra + '<object id="2"><booleanshape objectid="1" operation="' + operation + '">' +
      '<boolean objectid="1" transform="1 0 0 0 1 0 0 0 1 1 0 0"/></booleanshape></object>', '<item objectid="2"/>');
    const r = await inspect(page, xml);
    expect(r.min.x).toBeCloseTo(min);
    expect(r.max.x).toBeCloseTo(max);
    expect(r.max.y).toBeCloseTo(operation === 'union' ? 2 : 1);

    // 将第一次运算的结果整体平移后再并入原四面体，不能绕过内层运算。
    const nested = xml.replace('</resources>', '<object id="3"><booleanshape objectid="2" operation="union" ' +
      'transform="1 0 0 0 1 0 0 0 1 5 0 0"><boolean objectid="1"/></booleanshape></object></resources>')
      .replace('<item objectid="2"/>', '<item objectid="3"/>');
    const group = await inspect(page, nested);
    expect(group.min.x).toBeCloseTo(0);
    expect(group.max.x).toBeCloseTo(5 + max);
  });
}
