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
//        [IN] implicit 对隐式体检查第一张面的颜色及射线交点，避免传回整张细分网格
//Result: 坐标、材质、纹理索引及可选拾取位置
async function inspect(page, xml, files = {}, root = '3D/main.model', implicit = false) {
  const entries = {
    '_rels/.rels': `<Relationships><Relationship Target="/${root}" Id="r" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`,
    [root]: xml, ...files
  };
  const data = zipSync(Object.fromEntries(Object.entries(entries).map(([key, value]) =>
    [key, typeof value === 'string' ? strToU8(value) : value])));
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.OV?.Engine));
  return page.evaluate(async ({bytes, implicit}) => {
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
    let lowest;
    model.EnumerateVertices(p => {
      if (!lowest || p.y < lowest[1] || (p.y === lowest[1] && (p.x < lowest[0] || (p.x === lowest[0] && p.z < lowest[2])))) lowest = [p.x, p.y, p.z];
    });
    model.EnumerateMeshInstances(instance => {
      const mesh = instance.mesh;
      for (let i = 0; i < (implicit ? 1 : mesh.TriangleCount()); i++) {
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
    let hit;
    if (implicit) {
      const root = await new Promise(resolve => {
        engine.ConvertModelToThreeObject(model, new engine.ModelToThreeConversionParams(), new engine.ModelToThreeConversionOutput(),
          {onTextureLoaded: () => {}, onModelLoaded: resolve});
      });
      root.updateMatrixWorld(true);
      const origin = root.position.clone().set(0.34, 0.27, 3), direction = root.position.clone().set(0, 0, -1);
      const intersections = [];
      root.traverse(obj => {
        if (obj.isMesh) obj.raycast({ray:{origin, direction}, near:0, far:10}, intersections);
      });
      hit = intersections.sort((a, b) => a.distance - b.distance)[0]?.point.z;
    }
    return {faces, hit, closed: !implicit && engine.IsTwoManifold(model), area: engine.CalculateSurfaceArea(model), lowest, encrypted: model.hasEncryptedParts, min: box.min, max: box.max, unit: model.GetUnit(), textures};
  }, {bytes: Array.from(data), implicit});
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
  const shaderErrors = [];
  page.on('console', msg => {
    if (msg.type() === 'error' && msg.text().includes('Shader Error')) shaderErrors.push(msg.text());
  });
  const r = await inspect(page, part(texture + texture.replace('id="3"', 'id="5"').replace('id="4"', 'id="6"').replace('texid="3"', 'texid="5"') +
    '<m:colorgroup id="2"><m:color color="#0000FF00"/><m:color color="#FF000050"/></m:colorgroup>' +
    '<m:multiproperties id="7" pids="4 2 6" blendmethods="mix multiply"><m:multi pindices="0 0 1"/><m:multi pindices="1 1 2"/></m:multiproperties>' +
    object(face + ' pid="7" p1="0" p2="1"/>')), {'3D/textures/p.png':png});
  expect(r.faces[0].map).toBe(png.length);
  expect(r.textures).toBeGreaterThanOrEqual(2);
  expect(r.faces[0].uv1).toEqual({x:0,y:1});
  expect(r.faces[0].alpha).toEqual([0,80/255,0]);
  // 无光照材质沿用多属性贴图的着色逻辑，重复切换时也必须能编译和链接。
  await page.evaluate(() => {
    for (const unlit of [true, false, true]) {
      window.modelViewerTest.setOrthographicView({
        center: [1,1,0], right: [1,0,0], up: [0,1,0], unit: 0.01, size: [512,512], unlit,
      });
    }
  });
  expect(shaderErrors).toEqual([]);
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

test('空构建清单和全加密构建项分别说明无法显示的原因', async ({page}) => {
  await expect(inspect(page, part(object(), ''))).rejects.toThrow(/构建清单为空/);
  await expect(inspect(page, part('', '<item p:path="/secret.model" objectid="1"/>'), {
    'secret.model': new Uint8Array([1, 2, 3]),
    '3D/_rels/main.model.rels': '<Relationships><Relationship Type="http://schemas.openxmlformats.org/package/2006/relationships/encryptedfile" Target="/secret.model"/></Relationships>'
  })).rejects.toThrow(/加密/);
});

test('跨部件位移网格按通道、纹理原点及方向生成起伏，并封闭阶跃边界', async ({page}) => {
  // 只有左下角为蓝色，其他三个像素为红色。整个方形面朝向负 Y。
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR4AWP8z8DwnwEImBgZ/jOAAAAlGQMCUyfcdAAAAABJRU5ErkJggg==', 'base64');
  const body = `<d:displacement2d id="2" path="/a.png" channel="B" filter="nearest" tilestyleu="none" tilestylev="none"/>
    <d:normvectorgroup id="3"><d:normvector x="0" y="-1" z="0"/></d:normvectorgroup>
    <d:disp2dgroup id="4" dispid="2" nid="3" height="4">
    <d:disp2dcoord u="0" v="0" n="0"/><d:disp2dcoord u="1" v="0" n="0"/>
    <d:disp2dcoord u="1" v="1" n="0"/><d:disp2dcoord u="0" v="1" n="0"/></d:disp2dgroup>
    <object id="1"><d:displacementmesh><d:vertices>
    <d:vertex x="0" y="0" z="0"/><d:vertex x="2" y="0" z="0"/>
    <d:vertex x="2" y="0" z="2"/><d:vertex x="0" y="0" z="2"/>
    </d:vertices><d:triangles did="4">
    <d:triangle v1="0" v2="1" v3="2" d1="0" d2="1" d3="2"/>
    <d:triangle v1="0" v2="2" v3="3" d1="0" d2="2" d3="3"/>
    </d:triangles></d:displacementmesh></object>`;
  const main = part('', '<item p:path="/other.model" objectid="1" transform="1 0 0 0 1 0 0 0 1 5 0 0"/>');
  const files = {'a.png': image, 'other.model': part(body, '').replace('<model ', '<model xmlns:d="http://schemas.3mf.io/3dmanufacturing/displacement/2023/10" ')};
  const result = await inspect(page, main, files);
  expect(result.min.y).toBe(-4);
  expect(result.area).toBeCloseTo(20);
  expect(result.lowest).toEqual([5, -4, 0]);
  files['other.model'] = files['other.model'].replace('nearest', 'linear');
  const linear = await inspect(page, main, files);
  expect(linear.min.y).toBeCloseTo(-4);
  expect(linear.area).toBeLessThan(result.area);
  // 位移对象也能作为布尔树的操作数，内层高度须先于外部平移生效。
  const closed = files['other.model'].replace('linear', 'nearest')
    .replace('</d:vertices>', '<d:vertex x="0" y="1" z="0"/><d:vertex x="2" y="1" z="0"/>' +
      '<d:vertex x="2" y="1" z="2"/><d:vertex x="0" y="1" z="2"/></d:vertices>')
    .replace('</d:triangles>', [[6,5,4],[7,6,4],[1,0,4],[1,4,5],[2,1,5],[2,5,6],[3,2,6],[3,6,7],[0,3,7],[0,7,4]]
      .map(([a,b,c]) => '<d:triangle v1="'+a+'" v2="'+b+'" v3="'+c+'"/>').join('') + '</d:triangles>');
  expect((await inspect(page, main, {...files, 'other.model':closed})).closed).toBe(true);
  // 四个像素高度均不同，阶梯中间的竖边和四周的侧壁也必须两两配对。
  const ramp = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGklEQVR4AWNkYDjwn4HBnoGZgeFBAwPDQwYAJagEROGnSwIAAAAASUVORK5CYII=', 'base64');
  expect((await inspect(page, main, {'a.png':ramp, 'other.model':closed})).closed).toBe(true);
  // 公共对角线反向插值，中心恰在舍入分界上时也不能在板内额外生成两堵墙。
  const shifted = closed.replaceAll('x="0"', 'x="0.000000003"');
  expect((await inspect(page, main, {'a.png':ramp, 'other.model':shifted})).closed).toBe(true);
  const union = closed.replace('</resources>',
    '<object id="5"><booleanshape operation="union" objectid="1"><boolean objectid="1" transform="1 0 0 0 1 0 0 0 1 6 0 0"/></booleanshape></object></resources>');
  const combined = await inspect(page, main.replace('objectid="1"', 'objectid="5"'), {...files, 'other.model':union});
  expect(combined.min.y).toBe(-4);
  expect(combined.max.x).toBe(13);
  const relief = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAUAAAAECAYAAABGM/VAAAAARUlEQVR4AQXBMQ2AMAAAsLJwI4CLk4PsQgIaEDAVCzKmAgEIQAkauMmS0XZMjRkRKw6BDQk3HlSBERk7LhQ9LwYs+HD6AZyLCmdxLshIAAAAAElFTkSuQmCC', 'base64');
  // 将起伏板与偏移的立方体求交，多个斜面在一个网格顶点相交时仍需保持闭合。
  const slab = (id, h, displaced) => {
    const vertices = [[25,25,h],[25,0,h],[25,25,0],[25,0,0],[0,25,h],[0,25,0],[0,0,h],[0,0,0]]
      .map(([x,y,z]) => '<vertex x="'+x+'" y="'+y+'" z="'+z+'"/>').join('');
    const tris = [[4,6,0],[0,6,1],[0,1,2],[5,0,2],[3,6,7],[6,4,7],[1,6,3],[7,4,5],[4,0,5],[2,1,3],[3,5,2],[7,5,3]];
    const uv = [' d1="3" d2="0" d3="2"', ' d1="2" d2="0" d3="1"'];
    const faces = tris.map(([a,b,c], i) => '<triangle v1="'+a+'" v2="'+b+'" v3="'+c+'"'+
      (displaced && i < 2 ? uv[i] : '')+'/>').join('');
    const mesh = displaced ? 'd:displacementmesh' : 'mesh';
    return '<object id="'+id+'"><'+mesh+'><vertices>'+vertices+'</vertices><triangles did="4">'+faces+'</triangles></'+mesh+'></object>';
  };
  const clipped = closed.replace('nearest', 'linear').replace('y="-1" z="0"', 'y="0" z="1"')
    .replace(/<object id="1">.*?<\/object>/s, slab(1, 5, true) + slab(6, 25, false) +
      '<object id="5"><booleanshape operation="intersection" objectid="1"><boolean objectid="6" transform="1 0 0 0 1 0 0 0 1 10 10 0"/></booleanshape></object>');
  const overlap = await inspect(page, main.replace('objectid="1"', 'objectid="5"'), {'a.png':relief, 'other.model':clipped});
  expect(overlap.min.x).toBeCloseTo(15);
  expect(overlap.max.y).toBeCloseTo(25);
  expect(overlap.closed).toBe(true);
});

test('隐式函数按位置调用子函数，等值面只取求值域内的球体并保留体颜色', async ({page}) => {
  const xml = part(`<i:implicitfunction id="3"><i:in><i:vector identifier="pos"/></i:in>
    <i:length identifier="len"><i:in><i:vectorref identifier="A" ref="inputs.pos"/></i:in><i:out><i:scalar identifier="result"/></i:out></i:length>
    <i:constant identifier="r" value="1"><i:out><i:scalar identifier="value"/></i:out></i:constant>
    <i:subtraction identifier="sub"><i:in><i:scalarref identifier="A" ref="len.result"/><i:scalarref identifier="B" ref="r.value"/></i:in>
    <i:out><i:scalar identifier="result"/></i:out></i:subtraction><i:out><i:scalarref identifier="shape" ref="sub.result"/></i:out></i:implicitfunction>
    <i:implicitfunction id="4"><i:in><i:vector identifier="pos"/></i:in>
    <i:constresourceid identifier="id" value="3"><i:out><i:resourceid identifier="value"/></i:out></i:constresourceid>
    <i:functioncall identifier="call"><i:in><i:resourceref identifier="functionID" ref="id.value"/><i:vectorref identifier="pos" ref="inputs.pos"/></i:in>
    <i:out><i:scalar identifier="shape"/></i:out></i:functioncall>
    <i:constvec identifier="red" x="1" y="0" z="0"><i:out><i:vector identifier="vector"/></i:out></i:constvec>
    <i:out><i:scalarref identifier="shape" ref="call.shape"/><i:vectorref identifier="color" ref="red.vector"/></i:out></i:implicitfunction>
    <v:volumedata id="5"><v:color functionid="4" channel="color"/></v:volumedata>
    <object id="2"><mesh><vertices><vertex x="-2" y="-2" z="-2"/><vertex x="2" y="2" z="2"/></vertices></mesh></object>
    <object id="1"><v:levelset functionid="4" meshid="2" meshbboxonly="true" channel="shape" volumeid="5"/></object>`)
    .replace('<model ', '<model xmlns:i="http://schemas.3mf.io/3dmanufacturing/implicit/2023/12" xmlns:v="http://schemas.3mf.io/3dmanufacturing/volumetric/2022/01" ');
  const result = await inspect(page, xml, {}, undefined, true);
  expect(result.max.x).toBeCloseTo(1, 2);
  expect(result.min.y).toBeCloseTo(-1, 2);
  expect(result.area).toBeCloseTo(4 * Math.PI, 1);
  expect(result.faces[0].colors[0]).toMatchObject({r:255, g:0, b:0});
  // 求值域可能远大于被包围的实体，检查小球未被粗采样退化为八面体。
  const wide = xml.replaceAll('="-2"', '="-80"').replaceAll('="2" y="2" z="2"', '="80" y="80" z="80"');
  expect((await inspect(page, wide, {}, undefined, true)).area).toBeCloseTo(4 * Math.PI, 1);
  // 早期隐式扩展以 function 命名，先用齐次矩阵缩放，再按分量截取单元坐标。
  const legacy = xml.replaceAll('i:implicitfunction', 'i:function')
    .replace('<i:length identifier="len">', `
    <i:constmat identifier="scale" matrix="2 0 0 0 0 2 0 0 0 0 2 0 0 0 0 1"><i:in><i:scalarref identifier="m00" ref=""/></i:in><i:out><i:matrix identifier="matrix"/></i:out></i:constmat>
    <i:matvecmultiplication identifier="transform"><i:in><i:matrixref identifier="A" ref="scale.matrix"/><i:vectorref identifier="B" ref="inputs.pos"/></i:in><i:out><i:vector identifier="result"/></i:out></i:matvecmultiplication>
    <i:constvec identifier="cell" x="6" y="6" z="6"><i:out><i:vector identifier="vector"/></i:out></i:constvec>
    <i:fmod identifier="repeat"><i:in><i:vectorref identifier="A" ref="transform.result"/><i:vectorref identifier="B" ref="cell.vector"/></i:in><i:out><i:vector identifier="result"/></i:out></i:fmod>
    <i:length identifier="len">`)
    .replace('ref="inputs.pos"/></i:in><i:out><i:scalar identifier="result"', 'ref="repeat.result"/></i:in><i:out><i:scalar identifier="result"');
  const scaled = await inspect(page, legacy, {}, undefined, true);
  expect(scaled.min.x).toBeCloseTo(-0.5, 3);
  expect(scaled.max.y).toBeCloseTo(0.5, 3);
  // 周期小于粗网格的两倍步长时，拾取必须命中最外层曲面，不能返回盒面或内部细胞。
  const dense = xml.replace('<i:out><i:scalarref identifier="shape" ref="sub.result"/>', `
    <i:constant identifier="frequency" value="50"><i:out><i:scalar identifier="value"/></i:out></i:constant>
    <i:multiplication identifier="mul"><i:in><i:scalarref identifier="A" ref="len.result"/><i:scalarref identifier="B" ref="frequency.value"/></i:in><i:out><i:scalar identifier="result"/></i:out></i:multiplication>
    <i:cos identifier="wave"><i:in><i:scalarref identifier="A" ref="mul.result"/></i:in><i:out><i:scalar identifier="result"/></i:out></i:cos>
    <i:max identifier="clip"><i:in><i:scalarref identifier="A" ref="wave.result"/><i:scalarref identifier="B" ref="sub.result"/></i:in><i:out><i:scalar identifier="result"/></i:out></i:max>
    <i:out><i:scalarref identifier="shape" ref="clip.result"/>`);
  const outerRadius = 15.5 * Math.PI / 50;
  expect((await inspect(page, dense, {}, undefined, true)).hit).toBeCloseTo(Math.sqrt(outerRadius ** 2 - 0.34 ** 2 - 0.27 ** 2), 4);
});

test('3MF 梁格扩展按半径、端帽、节点球与逐梁材质生成三角网格', async ({page}) => {
  const xml = part(`<basematerials id="6">
      <base name="red" displaycolor="#FF0000"/>
      <base name="blue" displaycolor="#0000FF"/>
    </basematerials>
    <object id="1" type="model">
      <mesh>
        <vertices>
          <vertex x="0" y="0" z="0"/>
          <vertex x="10" y="0" z="0"/>
        </vertices>
        <triangles/>
        <b:beamlattice radius="1" minlength="0.01" cap="butt" ballmode="mixed" ballradius="2.5" pid="6" pindex="0">
          <b:beams>
            <b:beam v1="0" v2="1" r1="2" r2="1" cap1="hemisphere" cap2="butt" pid="6" p1="1"/>
          </b:beams>
          <b:balls>
            <b:ball vindex="1"/>
          </b:balls>
        </b:beamlattice>
      </mesh>
    </object>`, '<item objectid="1"/>')
    .replace('<model ', '<model xmlns:b="http://schemas.3mf.io/3dmanufacturing/beamlattice/2017/02" ');
  const r = await inspect(page, xml);
  // 起点半球半径 2 延伸至 x=-2，终点节点球半径 2.5 延伸至 x=12.5 且横向半径为 2.5。
  expect(r.min.x).toBeCloseTo(-2, 1);
  expect(r.max.x).toBeCloseTo(12.5, 1);
  expect(r.max.y).toBeCloseTo(2.5, 1);
  expect(r.faces.some(f => f.color?.r === 0 && f.color?.b === 255)).toBe(true);
  expect(r.faces.some(f => f.color?.r === 255 && f.color?.b === 0)).toBe(true);
});

test('3MF 梁格裁剪模式按 clippingmesh 保留内部梁段', async ({page}) => {
  const boxVerts = [[0,0,0],[10,0,0],[10,10,0],[0,10,0],[0,0,10],[10,0,10],[10,10,10],[0,10,10]]
    .map(([x,y,z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('');
  const boxTris = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[2,3,7],[2,7,6],[1,2,6],[1,6,5],[3,0,4],[3,4,7]]
    .map(([a,b,c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('');
  const xml = part(`<object id="1" type="model"><mesh><vertices>${boxVerts}</vertices><triangles>${boxTris}</triangles></mesh></object>
    <object id="2" type="model">
      <mesh>
        <vertices>
          <vertex x="-10" y="5" z="5"/>
          <vertex x="20" y="5" z="5"/>
        </vertices>
        <triangles/>
        <b:beamlattice radius="0.5" minlength="0.01" cap="butt" clippingmode="inside" clippingmesh="1">
          <b:beams><b:beam v1="0" v2="1"/></b:beams>
        </b:beamlattice>
      </mesh>
    </object>`, '<item objectid="2"/>')
    .replace('<model ', '<model xmlns:b="http://schemas.3mf.io/3dmanufacturing/beamlattice/2017/02" ');
  const r = await inspect(page, xml);
  expect(r.min.x).toBeCloseTo(0, 2);
  expect(r.max.x).toBeCloseTo(10, 2);
  expect(r.max.y - r.min.y).toBeCloseTo(1, 1);
});

test('3MF 布尔操作数跨部件引用外部 .model 资源时正确执行布尔运算', async ({page}) => {
  const cube = (id, x0, y0, z0, x1, y1, z1) => {
    const verts = [[x0,y0,z0],[x1,y0,z0],[x1,y1,z0],[x0,y1,z0],[x0,y0,z1],[x1,y0,z1],[x1,y1,z1],[x0,y1,z1]]
      .map(([x,y,z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('');
    const tris = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[2,3,7],[2,7,6],[1,2,6],[1,6,5],[3,0,4],[3,4,7]]
      .map(([a,b,c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('');
    return `<object id="${id}" type="model"><mesh><vertices>${verts}</vertices><triangles>${tris}</triangles></mesh></object>`;
  };
  const externalPart = `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
    <resources>${cube(1, 0, 0, 0, 10, 10, 10)}${cube(2, 5, -1, -1, 12, 11, 11)}</resources><build/></model>`;
  const mainXml = `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    xmlns:p="http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
    xmlns:bo="http://schemas.3mf.io/3dmanufacturing/booleanoperations/2023/07">
    <resources>
      <object id="3" type="model">
        <bo:booleanshape objectid="1" path="/3D/parts.model" operation="difference">
          <bo:boolean objectid="2" path="/3D/parts.model"/>
        </bo:booleanshape>
      </object>
    </resources>
    <build><item objectid="3"/></build></model>`;
  const r = await inspect(page, mainXml, {'3D/parts.model': externalPart});
  // [0,10]^3 减去 x>=5 半块后仅剩 [0,5] x [0,10] x [0,10]。
  expect(r.min.x).toBeCloseTo(0, 3);
  expect(r.max.x).toBeCloseTo(5, 3);
  expect(r.max.y).toBeCloseTo(10, 3);
  expect(r.max.z).toBeCloseTo(10, 3);
});

test('3MF 布尔并集包含梁格操作数时闭合球帽并正确合并几何', async ({page}) => {
  const boxVerts = [[10,0,0],[16,0,0],[16,6,0],[10,6,0],[10,0,6],[16,0,6],[16,6,6],[10,6,6]]
    .map(([x,y,z]) => `<vertex x="${x}" y="${y}" z="${z}"/>`).join('');
  const boxTris = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[2,3,7],[2,7,6],[1,2,6],[1,6,5],[3,0,4],[3,4,7]]
    .map(([a,b,c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join('');
  const xml = `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    xmlns:b="http://schemas.3mf.io/3dmanufacturing/beamlattice/2017/02"
    xmlns:bo="http://schemas.3mf.io/3dmanufacturing/booleanoperations/2023/07">
    <resources>
      <object id="1" type="model"><mesh>
        <vertices><vertex x="0" y="3" z="3"/><vertex x="10" y="3" z="3"/><vertex x="5" y="8" z="3"/></vertices>
        <triangles/>
        <b:beamlattice radius="1" minlength="0.01" cap="sphere">
          <b:beams><b:beam v1="0" v2="1"/><b:beam v1="0" v2="2"/><b:beam v1="1" v2="2"/></b:beams>
        </b:beamlattice>
      </mesh></object>
      <object id="2" type="model"><mesh><vertices>${boxVerts}</vertices><triangles>${boxTris}</triangles></mesh></object>
      <object id="3" type="model">
        <bo:booleanshape objectid="1" operation="union"><bo:boolean objectid="2"/></bo:booleanshape>
      </object>
    </resources>
    <build><item objectid="3"/></build></model>`;
  const r = await inspect(page, xml);
  // 梁格左端球帽延至 x=-1，上端球帽延至 y=9，并入的立方体延至 x=16。
  expect(r.min.x).toBeCloseTo(-1, 1);
  expect(r.max.x).toBeCloseTo(16, 1);
  expect(r.max.y).toBeCloseTo(9, 1);
});

test('3MF 超高密度位移网格自动按整除步长降采样并保留位移高度', async ({page}) => {
  // 1x1 像素（G=255）配 u/v 跨度 1500（原细分达 225 万纹素单元，超 100 万阈值），位移高度 5mm。
  const greenPng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==', 'base64');
  const xml = `<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
    xmlns:d="http://schemas.3mf.io/3dmanufacturing/displacement/2023/10">
    <resources>
      <d:displacement2d id="10" path="/3D/Textures/h.png" channel="G" filter="nearest" tilestyleu="wrap" tilestylev="wrap"/>
      <d:normvectorgroup id="11"><d:normvector x="0" y="0" z="1"/></d:normvectorgroup>
      <d:disp2dgroup id="12" dispid="10" nid="11" height="5" offset="0">
        <d:disp2dcoord u="0" v="0" n="0" f="1"/>
        <d:disp2dcoord u="1500" v="0" n="0" f="1"/>
        <d:disp2dcoord u="1500" v="1500" n="0" f="1"/>
        <d:disp2dcoord u="0" v="1500" n="0" f="1"/>
      </d:disp2dgroup>
      <object id="1" type="model">
        <d:displacementmesh>
          <d:vertices>
            <d:vertex x="0" y="0" z="0"/><d:vertex x="10" y="0" z="0"/>
            <d:vertex x="10" y="10" z="0"/><d:vertex x="0" y="10" z="0"/>
          </d:vertices>
          <d:triangles did="12">
            <d:triangle v1="0" v2="1" v3="2" d1="0" d2="1" d3="2"/>
            <d:triangle v1="0" v2="2" v3="3" d1="0" d2="2" d3="3"/>
          </d:triangles>
        </d:displacementmesh>
      </object>
    </resources>
    <build><item objectid="1"/></build></model>`;
  const r = await inspect(page, xml, {'3D/Textures/h.png': greenPng}, undefined, true);
  // 裙边底面留在 z=0，位移顶面抬升至 z=5。
  expect(r.min.z).toBeCloseTo(0, 2);
  expect(r.max.z).toBeCloseTo(5, 2);
  expect(r.max.x).toBeCloseTo(10, 2);
});
