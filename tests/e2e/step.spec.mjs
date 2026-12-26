//////////////////////////////////////////////////////////////////////////
//Desc:  通过真实 OCCT 工作线程验证 STEP 实体及单独指定的面材质。
import {readFileSync} from 'node:fs';
import {test, expect} from '@playwright/test';

// 四面体同时包含实体底色和单面覆盖色，便于区分两条材质导入路径。
const tetrahedron = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION((''),'2;1');
FILE_NAME('test.step','2026-01-01T00:00:00',(''),(''),'','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1=APPLICATION_CONTEXT('automotive design');
#2=PRODUCT_CONTEXT('',#1,'mechanical');
#3=PRODUCT('T','T','',(#2));
#4=PRODUCT_DEFINITION_FORMATION('','',#3);
#5=PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#6=PRODUCT_DEFINITION('design','',#4,#5);
#7=PRODUCT_DEFINITION_SHAPE('','',#6);
#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=FACETED_BREP_SHAPE_REPRESENTATION('',(#10),#11);
#10=FACETED_BREP('',#15);
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNIT_ASSIGNED_CONTEXT((#12,#13,#14))REPRESENTATION_CONTEXT('',''));
#12=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#13=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));
#14=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());
#15=CLOSED_SHELL('',(#20,#21,#22,#23));
#16=CARTESIAN_POINT('',(0.,0.,0.));
#17=CARTESIAN_POINT('',(10.,0.,0.));
#18=CARTESIAN_POINT('',(0.,10.,0.));
#19=CARTESIAN_POINT('',(0.,0.,10.));
#20=FACE_SURFACE('',(#24),#50,.T.);
#21=FACE_SURFACE('',(#25),#51,.T.);
#22=FACE_SURFACE('',(#26),#52,.T.);
#23=FACE_SURFACE('',(#27),#53,.T.);
#24=FACE_OUTER_BOUND('',#28,.T.);
#25=FACE_OUTER_BOUND('',#29,.T.);
#26=FACE_OUTER_BOUND('',#30,.T.);
#27=FACE_OUTER_BOUND('',#31,.T.);
#28=POLY_LOOP('',(#16,#18,#17));
#29=POLY_LOOP('',(#16,#17,#19));
#30=POLY_LOOP('',(#16,#19,#18));
#31=POLY_LOOP('',(#17,#18,#19));
#32=MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION('',(#33,#41),#11);
#33=STYLED_ITEM('',(#34),#10);
#34=PRESENTATION_STYLE_ASSIGNMENT((#35));
#35=SURFACE_STYLE_USAGE(.BOTH.,#36);
#36=SURFACE_SIDE_STYLE('',(#37));
#37=SURFACE_STYLE_FILL_AREA(#38);
#38=FILL_AREA_STYLE('',(#39));
#39=FILL_AREA_STYLE_COLOUR('',#40);
#40=COLOUR_RGB('',1.,0.6,0.);
#41=STYLED_ITEM('',(#42),#20);
#42=PRESENTATION_STYLE_ASSIGNMENT((#43));
#43=SURFACE_STYLE_USAGE(.BOTH.,#44);
#44=SURFACE_SIDE_STYLE('',(#45));
#45=SURFACE_STYLE_FILL_AREA(#46);
#46=FILL_AREA_STYLE('',(#47));
#47=FILL_AREA_STYLE_COLOUR('',#48);
#48=COLOUR_RGB('',0.02,0.8,1.);
#50=PLANE('',#54);
#51=PLANE('',#55);
#52=PLANE('',#56);
#53=PLANE('',#57);
#54=AXIS2_PLACEMENT_3D('',#16,#58,#62);
#55=AXIS2_PLACEMENT_3D('',#16,#59,#62);
#56=AXIS2_PLACEMENT_3D('',#16,#60,#63);
#57=AXIS2_PLACEMENT_3D('',#17,#61,#64);
#58=DIRECTION('',(0.,0.,-1.));
#59=DIRECTION('',(0.,-1.,0.));
#60=DIRECTION('',(-1.,0.,0.));
#61=DIRECTION('',(1.,1.,1.));
#62=DIRECTION('',(1.,0.,0.));
#63=DIRECTION('',(0.,1.,0.));
#64=DIRECTION('',(1.,-1.,0.));
ENDSEC;
END-ISO-10303-21;`;

test('STEP 实体及覆盖面的中间色和暗色保持原文件的 sRGB 值', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  const summary = await page.evaluate(async text => {
    await window.modelViewer.openFile(new File([text], 'tetrahedron.step'));
    return window.modelViewerTest.getModelSummary();
  }, tetrahedron);
  expect(summary.triangleCount).toBe(4);
  expect(summary.materials.map(m => m.color)).toEqual(expect.arrayContaining([[255, 153, 0], [5, 204, 255]]));
});

//////////////////////////////////////////////////////////////////////////
//Desc:  从浏览器实际使用的 OCCT 网格读取表面积及各三角面的材质。
//Params: [IN] page 测试页面
//        [IN] text STEP 原件内容
//Result: 表面积（平方毫米）、三角面材质、包围盒（毫米）、绘制顺序和边中点到 Z 轴的最小距离（毫米）
async function inspectStep(page, text) {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  return page.evaluate(async source => {
    const engine = window.OV.Engine;
    const importer = new engine.ImporterOcct();
    try {
      await new Promise((resolve, reject) => importer.Import('part.stp', 'stp', new TextEncoder().encode(source).buffer, {
        getDefaultMaterialColor: () => new engine.RGBColor(200, 200, 200),
        getDefaultLineMaterialColor: () => new engine.RGBColor(0, 0, 0),
        onSuccess: resolve,
        onError: () => reject(new Error(importer.GetErrorMessage())),
        onComplete: () => {},
      }));
      const model = importer.GetModel();
      const faces = [];
      const bounds = [];
      let radius = Infinity;
      for (let i = 0; i < model.MeshCount(); ++i) {
        const mesh = model.GetMesh(i);
        const materials = [];
        const max = [-Infinity, -Infinity, -Infinity];
        for (let j = 0; j < mesh.TriangleCount(); ++j) {
          const triangle = mesh.GetTriangle(j);
          const mat = model.GetMaterial(triangle.mat);
          const points = [triangle.v0, triangle.v1, triangle.v2].map(index => mesh.GetVertex(index));
          for (const point of points) {
            max[0] = Math.max(max[0], point.x);
            max[1] = Math.max(max[1], point.y);
            max[2] = Math.max(max[2], point.z);
          }
          for (let k = 0; k < 3; ++k) {
            const a = points[k], b = points[(k + 1) % 3];
            radius = Math.min(radius, Math.hypot(a.x + b.x, a.y + b.y) / 2);
          }
          materials.push([mat.color.r, mat.color.g, mat.color.b, mat.opacity]);
        }
        faces.push(materials);
        bounds.push({max, order: mesh.renderOrder});
      }
      return {area: engine.CalculateSurfaceArea(model), faces, radius, bounds};
    } finally {
      importer.Clear();
    }
  }, text);
}

test('内螺纹曲面三角形不能跨圈穿过通孔', async ({page}) => {
  // 取自 91780A533 隔离柱，FreeCAD 实测内半径 1.009955 毫米。只检查顶点无法发现跨孔连边。
  const {radius} = await inspectStep(page, readFileSync(new URL('../fixtures/thread.step', import.meta.url), 'utf8'));
  expect(radius).toBeGreaterThan(0.98);
  expect(radius).toBeLessThan(1.02);
});

test('螺旋 B 样条曲面不能在中段丢失整圈网格', async ({page}) => {
  // 样本来自 Ultimaker2 的 1152-B2P-B。两端完整时包围盒不变，用 FreeCAD 实体表面积核验。
  const {area} = await inspectStep(page, readFileSync(new URL('../fixtures/spring.step', import.meta.url), 'utf8'));
  expect(Math.abs(area - 562.7424)).toBeLessThan(562.7424 * 0.02);
});

test('STEP 实体透明度不影响另行指定颜色的不透明面', async ({page}) => {
  const text = tetrahedron.replace("SURFACE_SIDE_STYLE('',(#37))", "SURFACE_SIDE_STYLE('',(#37,#65))")
    .replace('ENDSEC;\nEND-ISO', `#65=SURFACE_STYLE_RENDERING_WITH_PROPERTIES(.NORMAL_SHADING.,#40,(#66));
#66=SURFACE_STYLE_TRANSPARENT(0.3);
ENDSEC;
END-ISO`);
  const {faces} = await inspectStep(page, text);
  expect(faces[0][0][3]).toBe(1);
  for (const face of faces[0].slice(1)) expect(face[3]).toBeCloseTo(0.7, 2);
});

const assembly = tetrahedron.replace("('',(#10),#11)", "('',(#54,#10),#11)")
    .replace('ENDSEC;\nEND-ISO', `#70=PRODUCT('Assembly','Assembly','',(#2));
#71=PRODUCT_DEFINITION_FORMATION('','',#70);
#72=PRODUCT_DEFINITION('design','',#71,#5);
#73=PRODUCT_DEFINITION_SHAPE('','',#72);
#74=SHAPE_DEFINITION_REPRESENTATION(#73,#75);
#75=SHAPE_REPRESENTATION('',(#54,#76),#11);
#76=AXIS2_PLACEMENT_3D('',#17,#58,#62);
#77=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#78,#80);
#78=(REPRESENTATION_RELATIONSHIP('','',#9,#75)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#79)SHAPE_REPRESENTATION_RELATIONSHIP());
#79=ITEM_DEFINED_TRANSFORMATION('','',#54,#76);
#80=PRODUCT_DEFINITION_SHAPE('','',#81);
#81=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','T','',#72,#6,$);
ENDSEC;
END-ISO`);

test('装配中有位移的零件保留面覆盖色', async ({page}) => {
  const {faces} = await inspectStep(page, assembly);
  expect(faces[0]).toEqual([[5, 204, 255, 1], [255, 153, 0, 1], [255, 153, 0, 1], [255, 153, 0, 1]]);
});

test('STEP 装配面使用预定义绿色时保留本色，其他面沿用实体底色', async ({page}) => {
  const text = assembly.replace("COLOUR_RGB('',0.02,0.8,1.)", "DRAUGHTING_PRE_DEFINED_COLOUR('green')");
  const {faces} = await inspectStep(page, text);
  expect(faces[0][0]).toEqual([0, 255, 0, 1]);
  expect(faces[0][1]).toEqual([255, 153, 0, 1]);
});

test('同一产品中两个面数相同的实体按形状引用顺序分配材质', async ({page}) => {
  const bodies = assembly
    .replace("FACETED_BREP_SHAPE_REPRESENTATION('',(#54,#10)", "SHAPE_REPRESENTATION('',(#54,#10,#110)")
    .replace("('',(#33,#41),#11)", "('',(#33,#41,#65),#11)")
    .replace('ENDSEC;\nEND-ISO', `#65=STYLED_ITEM('',(#42),#110);
#110=FACETED_BREP('',#115);
#115=CLOSED_SHELL('',(#120,#121,#122,#123));
#120=FACE_SURFACE('',(#124),#50,.T.);
#121=FACE_SURFACE('',(#125),#51,.T.);
#122=FACE_SURFACE('',(#126),#52,.T.);
#123=FACE_SURFACE('',(#127),#53,.T.);
#124=FACE_OUTER_BOUND('',#28,.T.);
#125=FACE_OUTER_BOUND('',#29,.T.);
#126=FACE_OUTER_BOUND('',#30,.T.);
#127=FACE_OUTER_BOUND('',#31,.T.);
ENDSEC;
END-ISO`);
  const {faces} = await inspectStep(page, bodies);
  expect(faces).toHaveLength(2);
  expect(faces[0][1]).toEqual([255, 153, 0, 1]);
  expect(faces[1][1]).toEqual([5, 204, 255, 1]);
});

test('STEP 装配中的覆盖样式作用于指定面，不能误用被覆盖的实体样式编号', async ({page}) => {
  const text = assembly.replace("STYLED_ITEM('',(#42),#20)", "OVER_RIDING_STYLED_ITEM('',(#42),#20,#33)");
  const {faces} = await inspectStep(page, text);
  expect(faces[0][0]).toEqual([5, 204, 255, 1]);
  expect(faces[0][1]).toEqual([255, 153, 0, 1]);
});

test('OCCT 拆分交错排列的壳后，面色仍跟随原来的三角面', async ({page}) => {
  // 第二个四面体沿 X 平移 20 毫米，两组面交错引用，OCCT 会按连通性重新分组。
  const points = tetrahedron.slice(tetrahedron.indexOf('#16='), tetrahedron.indexOf('#32='));
  const planes = tetrahedron.slice(tetrahedron.indexOf('#50='), tetrahedron.indexOf('ENDSEC;', tetrahedron.indexOf('#50=')));
  const second = (points + planes).replace(/#(\d+)/g, (_, id) => '#' + (Number(id) + 100))
    .replace(/CARTESIAN_POINT\('',\(([0-9.]+)/g, (_, x) => "CARTESIAN_POINT('',(" + (Number(x) + 20) + '.');
  const text = assembly.replace('(#20,#21,#22,#23)', '(#20,#120,#21,#121,#22,#122,#23,#123)')
    .replace('ENDSEC;\nEND-ISO', second + 'ENDSEC;\nEND-ISO')
    .replace("STYLED_ITEM('',(#42),#20)", "STYLED_ITEM('',(#42),#21)");
  const {faces} = await inspectStep(page, text);
  expect(faces).toHaveLength(2);
  expect(faces[0][1]).toEqual([5, 204, 255, 1]);
  expect(faces[1][1]).toEqual([255, 153, 0, 1]);
});

test('STEP 没有产品定义时仍能从独立曲面表示提取几何', async ({page}) => {
  const text = tetrahedron.replace(/#[1-8]=[^;]+;/g, '')
    .replace(/#9=[^;]+;\s*#10=[^;]+;/, `#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#15));`).replace('CLOSED_SHELL', 'OPEN_SHELL');
  const {area} = await inspectStep(page, text);
  expect(area).toBeCloseTo(150 + 50 * Math.sqrt(3), 3);
});

test('STEP 制图关系连接的实体表示可从产品入口加载', async ({page}) => {
  const text = tetrahedron.replace('#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);', `#8=SHAPE_DEFINITION_REPRESENTATION(#7,#70);
#70=SHAPE_REPRESENTATION('',(#54),#11);
#71=MECHANICAL_DESIGN_AND_DRAUGHTING_RELATIONSHIP('','',#70,#9);`);
  expect((await inspectStep(page, text)).faces[0]).toHaveLength(4);
});

test('STEP 映射零件的多边形共用错误支承平面时保留每个实例的位置和外形', async ({page}) => {
  const text = tetrahedron.replace(/#5[123],\.T\./g, '#50,.T.')
    .replace("('',(#10),#11)", "('',(#10,#54),#11)")
    .replace('ENDSEC;\nEND-ISO', `#70=PRODUCT('A','A','',(#2));
#71=PRODUCT_DEFINITION_FORMATION('','',#70);
#72=PRODUCT_DEFINITION('design','',#71,#5);
#73=PRODUCT_DEFINITION_SHAPE('','',#72);
#74=SHAPE_DEFINITION_REPRESENTATION(#73,#75);
#75=SHAPE_REPRESENTATION('',(#76,#77),#11);
#76=MAPPED_ITEM('',#78,#54);
#77=MAPPED_ITEM('',#78,#79);
#78=REPRESENTATION_MAP(#54,#9);
#79=AXIS2_PLACEMENT_3D('',#17,#58,#62);
#80=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','','',#72,#6,$);
#81=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','','',#72,#6,$);
ENDSEC;
END-ISO`);
  const {bounds, area} = await inspectStep(page, text);
  expect(bounds.map(b => b.max)).toEqual([[10, 10, 10], [20, 10, 10]]);
  expect(area).toBeCloseTo(300 + 100 * Math.sqrt(3), 3);
});

const strips = tetrahedron.replace('AUTOMOTIVE_DESIGN', 'AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF')
  .replace(/#9=[^;]+;\s*#10=[^;]+;/, `#9=SHAPE_REPRESENTATION('',(#54),#11);
#70=TESSELLATED_SHAPE_REPRESENTATION('',(#10),#11);
#71=SHAPE_REPRESENTATION_RELATIONSHIP('','',#70,#9);
#10=TESSELLATED_SOLID('',(#20),$);
#72=COORDINATES_LIST('',7,((0.,0.,0.),(0.,1.,0.),(1.,0.,0.),(1.,1.,0.),(2.,0.,0.),(2.,1.,0.),(3.,0.,0.)));`)
  .replace(/#15=[^;]+;/, '')
  .replace(/#20=[\s\S]+?#32=/, `#20=COMPLEX_TRIANGULATED_FACE('',#72,7,((0.,0.,-1.)),#50,(1,2,3,4,5,6,7),((1,2,3,4),(3,4,5,6,7)),());
#32=`);

test('AP242 后续三角带比首条更长时保留末端三角形', async ({page}) => {
  const {faces, area} = await inspectStep(page, strips);
  expect(faces[0]).toHaveLength(5);
  expect(area).toBeCloseTo(2.5, 5);
});

test('AP242 三角网格面的指定颜色优先于实体底色', async ({page}) => {
  const {faces} = await inspectStep(page, strips);
  expect(faces[0][0]).toEqual([5, 204, 255, 1]);
});

test('STEP 圆锥面接缝与参考轴反向时，三角网格覆盖凸台顶边', async ({page}) => {
  const {bounds} = await inspectStep(page, readFileSync(new URL('../fixtures/cone-seam.step', import.meta.url), 'utf8'));
  expect(bounds[0].max[1]).toBeCloseTo(13.19537, 4);
});

test('STEP 不透明共面实例按装配顺序绘制，后装入的实体覆盖前者', async ({page}) => {
  const text = assembly.replace("('',(#54,#76),#11)", "('',(#54,#76,#82),#11)")
    .replace('ENDSEC;\nEND-ISO', `#82=AXIS2_PLACEMENT_3D('',#17,#58,#62);
#83=CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(#84,#86);
#84=(REPRESENTATION_RELATIONSHIP('','',#9,#75)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#85)SHAPE_REPRESENTATION_RELATIONSHIP());
#85=ITEM_DEFINED_TRANSFORMATION('','',#54,#82);
#86=PRODUCT_DEFINITION_SHAPE('','',#87);
#87=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','T','',#72,#6,$);
ENDSEC;
END-ISO`);
  const {bounds} = await inspectStep(page, text);
  expect(bounds).toHaveLength(2);
  expect(bounds[0].max).toEqual(bounds[1].max);
  expect(bounds[0].order).toBeLessThan(bounds[1].order);
});
