//////////////////////////////////////////////////////////////////////////
//Desc:  通过真实 OCCT 工作线程验证 STEP 实体及单独指定的面材质。
import {readFileSync} from 'node:fs';
import {test, expect} from '@playwright/test';

import {tetrahedron, standalone, linked, mapped, strips, assembly, externalAssembly, occurrence} from '../fixtures/step-samples.mjs';

test('STEP 外部引用按主装配定位并复用同一零件', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  const summary = await page.evaluate(async ([root, part]) => {
    const file = new File([root], 'assembly.STEP');
    const pin = new File([part], 'pin.stp');
    Object.assign(file, {stepId: 'f0', stepRefs: [['parts/pin.stp', 'f1']]});
    Object.assign(pin, {stepId: 'f1', stepRefs: []});
    await window.modelViewer.openFile(file, file.name, {extraFiles: [pin]});
    return window.modelViewerTest.getModelSummary();
  }, [externalAssembly, tetrahedron]);
  expect(summary.meshInstanceCount).toBe(2);
  expect(summary.triangleCount).toBe(8);
  expect(summary.sceneBox.min).toEqual([10, 0, 0]);
  expect(summary.sceneBox.max).toEqual([40, 10, 10]);
});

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

test('STEP 同面多个内环在修复和三角剖分后保留孔的面积', async ({page}) => {
  // 在直角边长 10 mm 的底面上挖两个三角孔。内环与外环方向相反。
  const text = tetrahedron.replace('(#24),#50', '(#24,#101,#106),#50')
    .replace('#24=FACE_OUTER_BOUND', `#101=FACE_BOUND('',#102,.T.);
#102=POLY_LOOP('',(#103,#104,#105));
#103=CARTESIAN_POINT('',(1.,1.,0.));
#104=CARTESIAN_POINT('',(3.,1.,0.));
#105=CARTESIAN_POINT('',(1.,3.,0.));
#106=FACE_BOUND('',#107,.T.);
#107=POLY_LOOP('',(#108,#109,#110));
#108=CARTESIAN_POINT('',(4.,1.,0.));
#109=CARTESIAN_POINT('',(6.,1.,0.));
#110=CARTESIAN_POINT('',(4.,3.,0.));
#24=FACE_OUTER_BOUND`);
  // OCCT 局部修复失败时仍可能返回 success，必须同时核对诊断和网格。
  const failures = [];
  page.on('console', message => {
    if (message.text().includes('Operator FixShape failed')) failures.push(message.text());
  });
  const {area} = await inspectStep(page, text);
  expect(failures).toEqual([]);
  expect(area).toBeCloseTo(150 + 50 * Math.sqrt(3) - 4, 5);
});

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

  // 同一装配子件也可通过两条关系分别引用两个实体表示。
  const separate = bodies.replace("SHAPE_REPRESENTATION('',(#54,#10,#110)", "SHAPE_REPRESENTATION('',(#54)")
    .replace('ENDSEC;\nEND-ISO', `#90=FACETED_BREP_SHAPE_REPRESENTATION('',(#10,#54),#11);
#91=FACETED_BREP_SHAPE_REPRESENTATION('',(#110,#54),#11);
#92=SHAPE_REPRESENTATION_RELATIONSHIP('','',#9,#90);
#93=SHAPE_REPRESENTATION_RELATIONSHIP('','',#9,#91);
ENDSEC;
END-ISO`);
  const split = await inspectStep(page, separate);
  expect(split.faces).toEqual(faces);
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
  const {area} = await inspectStep(page, standalone);
  expect(area).toBeCloseTo(150 + 50 * Math.sqrt(3), 3);
});

test('STEP 制图关系连接的实体表示可从产品入口加载', async ({page}) => {
  expect((await inspectStep(page, linked)).faces[0]).toHaveLength(4);
});

test('STEP 映射零件的多边形共用错误支承平面时保留每个实例的位置和外形', async ({page}) => {
  const {bounds, area} = await inspectStep(page, mapped);
  expect(bounds.map(b => b.max)).toEqual([[10, 10, 10], [20, 10, 10]]);
  expect(area).toBeCloseTo(300 + 100 * Math.sqrt(3), 3);
});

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

test('未声明产品的装配按父件英寸单位平移毫米子件', async ({page}) => {
  const {bounds, area} = await inspectStep(page, readFileSync(new URL('../fixtures/step-mixed-units.step', import.meta.url), 'utf8'));
  expect(bounds.map(b => b.max.map(x => +x.toFixed(3)))).toEqual([[60.8, 10, 0], [25.4, 25.4, 0]]);
  expect(area).toBeCloseTo(745.16, 3);
});

test('装配关系指定的覆盖色优先于零件底色', async ({page}) => {
  const {faces} = await inspectStep(page, occurrence);
  expect(faces[0][1]).toEqual([5, 204, 255, 1]);
});

test('装配尺度大于窄带宽度时仍可见小曲面和窄平面', async ({page}) => {
  const {faces} = await inspectStep(page, readFileSync(new URL('../fixtures/step-slivers.step', import.meta.url), 'utf8'));
  expect(faces).toHaveLength(3);
  expect(faces[1].length).toBeGreaterThan(0);
  expect(faces[2].length).toBeGreaterThan(0);
});

test('缺少面边界记录的立方体仍有六个完整的面', async ({page}) => {
  const {area} = await inspectStep(page, readFileSync(new URL('../fixtures/step-orphan-loop.step', import.meta.url), 'utf8'));
  expect(Math.abs(area - 2400)).toBeLessThan(0.01);
});

test('紧凑变换的平移副本保留箱体与圆角面积', async ({page}) => {
  const {area} = await inspectStep(page, readFileSync(new URL('../fixtures/step-replicas.step', import.meta.url), 'utf8'));
  expect(Math.abs(area - 1583.708)).toBeLessThan(0.15);
});

test('按裁剪后尺寸划分椭圆孔，保留孔的半长轴', async ({page}) => {
  const {bounds} = await inspectStep(page, readFileSync(new URL('../fixtures/step-oversized-support.step', import.meta.url), 'utf8'));
  const extent = Math.max(...bounds.map(b => b.max[1]));
  expect(Math.abs(extent - 12.7)).toBeLessThan(0.03);
});

test('偏离支撑圆的端点附近没有向外突出的尖条', async ({page}) => {
  const {bounds} = await inspectStep(page, readFileSync(new URL('../fixtures/step-offset-arc.step', import.meta.url), 'utf8'));
  const extent = Math.max(...bounds.map(b => b.max[0]));
  expect(Math.abs(extent + 6.8255584)).toBeLessThan(0.0001);
});

test('公差超过短边时仍保留相邻窄面', async ({page}) => {
  const {area} = await inspectStep(page, readFileSync(new URL('../fixtures/step-tight-trim.step', import.meta.url), 'utf8'));
  expect(Math.abs(area - 4748.33)).toBeLessThan(1);
});

test('相反方向定义的窄带边界在两侧都有实际面积', async ({page}) => {
  const {area} = await inspectStep(page, readFileSync(new URL('../fixtures/step-reversed-strip.step', import.meta.url), 'utf8'));
  expect(Math.abs(area - 9.8e-7)).toBeLessThan(2.5e-7);
});

test('STEP 直线偏离拓扑端点时保留插针两端全部倒角', async ({page}) => {
  const {faces, area} = await inspectStep(page, readFileSync(new URL('../fixtures/step-pin.stp', import.meta.url), 'utf8'));
  expect(faces[0]).toHaveLength(28);
  const end = 0.2936;
  expect(area).toBeCloseTo(4 * 0.64 * 8.08 + 2 * end ** 2 + 4 * (end + 0.64) * Math.hypot(0.3, 0.1732), 4);
});

test('表示级颜色不能覆盖实体的独立颜色和面色', async ({page}) => {
  const text = tetrahedron.replace("('',(#33,#41),#11)", "('',(#33,#41,#65),#11)")
    .replace('ENDSEC;\nEND-ISO', "#65=STYLED_ITEM('',(#42),#9);\nENDSEC;\nEND-ISO");
  const {faces} = await inspectStep(page, text);
  expect(faces[0]).toEqual([[5, 204, 255, 1], [255, 153, 0, 1], [255, 153, 0, 1], [255, 153, 0, 1]]);
});

test('线性拉伸曲面和曲面曲线缺失母线引用时按参数曲线与顶点重建并保留面面积', async ({page}) => {
  const nullSwept = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION((''),'2;1');
FILE_NAME('null-swept.stp','2026-01-01T00:00:00',(''),(''),'','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));
ENDSEC;
DATA;
#1=APPLICATION_CONTEXT('automotive design');
#2=PRODUCT_CONTEXT('',#1,'mechanical');
#3=PRODUCT('P','P','',(#2));
#4=PRODUCT_DEFINITION_FORMATION('','',#3);
#5=PRODUCT_DEFINITION_CONTEXT('part definition',#1,'design');
#6=PRODUCT_DEFINITION('design','',#4,#5);
#7=PRODUCT_DEFINITION_SHAPE('','',#6);
#8=SHAPE_DEFINITION_REPRESENTATION(#7,#9);
#9=MANIFOLD_SURFACE_SHAPE_REPRESENTATION('',(#10),#11);
#10=SHELL_BASED_SURFACE_MODEL('',(#12));
#11=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#13))GLOBAL_UNIT_ASSIGNED_CONTEXT((#14,#15,#16))REPRESENTATION_CONTEXT('',''));
#12=OPEN_SHELL('',(#20,#21));
#13=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-6),#14,'distance_accuracy_value','');
#14=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));
#15=(NAMED_UNIT(*)PLANE_ANGLE_UNIT()SI_UNIT($,.RADIAN.));
#16=(NAMED_UNIT(*)SI_UNIT($,.STERADIAN.)SOLID_ANGLE_UNIT());
#20=ADVANCED_FACE('',(#22),#30,.T.);
#21=ADVANCED_FACE('',(#23),#31,.T.);
#22=FACE_OUTER_BOUND('',#24,.T.);
#23=FACE_OUTER_BOUND('',#25,.T.);
#24=EDGE_LOOP('',(#40,#41,#42,#43));
#25=EDGE_LOOP('',(#44,#45,#46,#47));
#30=SURFACE_OF_LINEAR_EXTRUSION('',$ /* NUL REF */,#32);
#31=PLANE('',#34);
#32=VECTOR('',#33,1.);
#33=DIRECTION('',(0.,0.,1.));
#34=AXIS2_PLACEMENT_3D('',#50,#33,#35);
#35=DIRECTION('',(1.,0.,0.));
#40=ORIENTED_EDGE('',*,*,#60,.T.);
#41=ORIENTED_EDGE('',*,*,#61,.T.);
#42=ORIENTED_EDGE('',*,*,#62,.F.);
#43=ORIENTED_EDGE('',*,*,#63,.F.);
#44=ORIENTED_EDGE('',*,*,#60,.T.);
#45=ORIENTED_EDGE('',*,*,#64,.T.);
#46=ORIENTED_EDGE('',*,*,#65,.T.);
#47=ORIENTED_EDGE('',*,*,#66,.T.);
#50=CARTESIAN_POINT('',(0.,0.,0.));
#51=CARTESIAN_POINT('',(4.,0.,0.));
#52=CARTESIAN_POINT('',(4.,0.,3.));
#53=CARTESIAN_POINT('',(0.,0.,3.));
#54=CARTESIAN_POINT('',(4.,2.,0.));
#55=CARTESIAN_POINT('',(0.,2.,0.));
#56=VERTEX_POINT('',#50);
#57=VERTEX_POINT('',#51);
#58=VERTEX_POINT('',#52);
#59=VERTEX_POINT('',#53);
#590=VERTEX_POINT('',#54);
#591=VERTEX_POINT('',#55);
#60=EDGE_CURVE('',#56,#57,#70,.T.);
#61=EDGE_CURVE('',#57,#58,#71,.T.);
#62=EDGE_CURVE('',#59,#58,#72,.T.);
#63=EDGE_CURVE('',#56,#59,#73,.T.);
#64=EDGE_CURVE('',#57,#590,#74,.T.);
#65=EDGE_CURVE('',#590,#591,#75,.T.);
#66=EDGE_CURVE('',#591,#56,#76,.T.);
#70=SURFACE_CURVE('',$ /* NUL REF */,(#80,#81),.PCURVE_S1.);
#71=SURFACE_CURVE('',#91,(#82),.PCURVE_S1.);
#72=SURFACE_CURVE('',$ /* NUL REF */,(#83),.PCURVE_S1.);
#73=SURFACE_CURVE('',#93,(#84),.PCURVE_S1.);
#74=LINE('',#51,#94);
#75=SURFACE_CURVE('',$ /* NUL REF */,(#85),.PCURVE_S1.);
#76=LINE('',#55,#96);
#80=PCURVE('',#30,#100);
#81=PCURVE('',#31,#101);
#82=PCURVE('',#30,#102);
#83=PCURVE('',#30,#103);
#84=PCURVE('',#30,#104);
#85=PCURVE('',#31,#105);
#91=LINE('',#51,#32);
#93=LINE('',#50,#32);
#94=VECTOR('',#95,1.);
#95=DIRECTION('',(0.,1.,0.));
#96=VECTOR('',#97,1.);
#97=DIRECTION('',(0.,-1.,0.));
#100=DEFINITIONAL_REPRESENTATION('',(#110),#120);
#101=DEFINITIONAL_REPRESENTATION('',(#111),#120);
#102=DEFINITIONAL_REPRESENTATION('',(#112),#120);
#103=DEFINITIONAL_REPRESENTATION('',(#113),#120);
#104=DEFINITIONAL_REPRESENTATION('',(#114),#120);
#105=DEFINITIONAL_REPRESENTATION('',(#115),#120);
#110=LINE('',#130,#140);
#111=LINE('',#130,#140);
#112=LINE('',#131,#141);
#113=LINE('',#132,#140);
#114=LINE('',#133,#141);
#115=B_SPLINE_CURVE_WITH_KNOTS('',1,(#134,#135),.UNSPECIFIED.,.F.,.F.,(2,2),(0.,4.),.UNSPECIFIED.);
#120=(GEOMETRIC_REPRESENTATION_CONTEXT(2)PARAMETRIC_REPRESENTATION_CONTEXT()REPRESENTATION_CONTEXT('2D',''));
#130=CARTESIAN_POINT('',(1.,0.));
#131=CARTESIAN_POINT('',(5.,0.));
#132=CARTESIAN_POINT('',(1.,3.));
#133=CARTESIAN_POINT('',(1.,0.));
#134=CARTESIAN_POINT('',(4.,2.));
#135=CARTESIAN_POINT('',(0.,2.));
#140=VECTOR('',#142,1.);
#141=VECTOR('',#143,1.);
#142=DIRECTION('',(1.,0.));
#143=DIRECTION('',(0.,1.));
ENDSEC;
END-ISO-10303-21;`;
  const {area} = await inspectStep(page, nullSwept);
  // 4x3 竖直拉伸面（12）+ 4x2 水平底面（8）= 20 平方毫米。
  expect(area).toBeCloseTo(20, 2);
});

test('AP242 三角网格面省略 pnindex 时自动补齐顶点索引并保留几何面积', async ({page}) => {
  const emptyComplex = strips.replace('(1,2,3,4,5,6,7)', '()');
  const complexRes = await inspectStep(page, emptyComplex);
  expect(complexRes.faces[0]).toHaveLength(5);
  expect(complexRes.area).toBeCloseTo(2.5, 5);

  const emptyTri = strips.replace(
    /#20=COMPLEX_TRIANGULATED_FACE[^;]+;/,
    "#20=TRIANGULATED_FACE('',#72,7,((0.,0.,-1.)),$,(),((1,2,3),(2,4,3)));"
  );
  const triRes = await inspectStep(page, emptyTri);
  expect(triRes.faces[0]).toHaveLength(2);
  expect(triRes.area).toBeCloseTo(1, 5);
});

test('Creo/AP203 经由 MAPPED_ITEM 连接的装配实例按变换矩阵展开显示', async ({page}) => {
  // 在四面体基础上构造无 CONTEXT_DEPENDENT_SHAPE_REPRESENTATION 的 Creo/AP203 MAPPED_ITEM 装配。
  const creoMapped = tetrahedron
    .replace("FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));", "FILE_SCHEMA(('CONFIG_CONTROL_DESIGN'));")
    .replace('ENDSEC;\nEND-ISO', `#100=PRODUCT('ASM','ASM','',(#2));
#101=PRODUCT_DEFINITION_FORMATION('','',#100);
#102=PRODUCT_DEFINITION('design','',#101,#5);
#103=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','inst1','',#102,#6,$);
#104=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','inst2','',#102,#6,$);
#105=PRODUCT_DEFINITION_SHAPE('','',#103);
#106=PRODUCT_DEFINITION_SHAPE('','',#104);
#107=REPRESENTATION_MAP(#54,#9);
#108=CARTESIAN_POINT('',(20.,0.,0.));
#109=AXIS2_PLACEMENT_3D('',#108,#58,#62);
#110=MAPPED_ITEM('',#107,#54);
#111=MAPPED_ITEM('',#107,#109);
#112=SHAPE_REPRESENTATION('',(#110),#11);
#113=SHAPE_REPRESENTATION('',(#111),#11);
#114=SHAPE_DEFINITION_REPRESENTATION(#105,#112);
#115=SHAPE_DEFINITION_REPRESENTATION(#106,#113);
ENDSEC;
END-ISO`);
  const {bounds} = await inspectStep(page, creoMapped);
  const xs = bounds.map(b => Math.round(b.max[0])).sort((a, b) => a - b);
  expect(xs).toEqual([10, 30]);
});

test('STEP 混合实体与开放壳体曲面时各自保持独立颜色而不串色', async ({page}) => {
  // 同一表示中同时包含橙色 FACETED_BREP 与青色 SHELL_BASED_SURFACE_MODEL（OPEN_SHELL）。
  const hybrid = tetrahedron
    .replace("#9=FACETED_BREP_SHAPE_REPRESENTATION('',(#10),#11);", "#9=SHAPE_REPRESENTATION('',(#10,#80),#11);")
    .replace('#32=MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION(\'\',(#33,#41),#11);',
      '#32=MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION(\'\',(#33,#95),#11);')
    .replace("#41=STYLED_ITEM('',(#42),#20);\n", '')
    .replace('ENDSEC;\nEND-ISO', `#80=SHELL_BASED_SURFACE_MODEL('',(#81));
#81=OPEN_SHELL('',(#82));
#82=ADVANCED_FACE('',(#83),#84,.T.);
#83=FACE_OUTER_BOUND('',#85,.T.);
#84=PLANE('',#86);
#85=EDGE_LOOP('',(#87,#88,#89));
#86=AXIS2_PLACEMENT_3D('',#90,#58,#62);
#87=ORIENTED_EDGE('',*,*,#91,.T.);
#88=ORIENTED_EDGE('',*,*,#92,.T.);
#89=ORIENTED_EDGE('',*,*,#93,.T.);
#90=CARTESIAN_POINT('',(20.,0.,0.));
#901=CARTESIAN_POINT('',(30.,0.,0.));
#902=CARTESIAN_POINT('',(20.,10.,0.));
#903=VERTEX_POINT('',#90);
#904=VERTEX_POINT('',#901);
#905=VERTEX_POINT('',#902);
#906=DIRECTION('',(1.,0.,0.));
#907=DIRECTION('',(-1.,1.,0.));
#908=DIRECTION('',(0.,-1.,0.));
#909=VECTOR('',#906,1.);
#910=VECTOR('',#907,1.);
#911=VECTOR('',#908,1.);
#912=LINE('',#90,#909);
#913=LINE('',#901,#910);
#914=LINE('',#902,#911);
#91=EDGE_CURVE('',#903,#904,#912,.T.);
#92=EDGE_CURVE('',#904,#905,#913,.T.);
#93=EDGE_CURVE('',#905,#903,#914,.T.);
#95=STYLED_ITEM('',(#42),#80);
ENDSEC;
END-ISO`);
  const {faces} = await inspectStep(page, hybrid);
  const colors = faces.map(f => f[0]);
  expect(colors).toEqual(expect.arrayContaining([[255, 153, 0, 1], [5, 204, 255, 1]]));
});
