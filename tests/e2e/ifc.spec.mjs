//////////////////////////////////////////////////////////////////////////
//Desc:  用浏览器实际加载随站点发布的 IFC 内核，验证实体、截面、扫掠及属性。
import {readFileSync} from 'node:fs';
import {test, expect} from '@playwright/test';

//////////////////////////////////////////////////////////////////////////
//Desc:  构造仅含一个可见构件的 IFC 文件。
//Params: [IN] body 定义编号为 20 的实体及其支撑几何
//        [IN] schema 文件声明的 IFC 版本
//        [IN] extra 构件关联的属性、样式等附加记录
//Result: 使用米制的完整 STEP 交换文本
function modelText(body, schema = 'IFC4', extra = '') {
  return `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');
FILE_NAME('','2026-01-01T00:00:00',(),(),'','','');
FILE_SCHEMA(('${schema}'));
ENDSEC;
DATA;
#1=IFCCARTESIANPOINT((0.,0.,0.));
#2=IFCAXIS2PLACEMENT3D(#1,$,$);
#3=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#2,$);
#4=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#5=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);
#6=IFCUNITASSIGNMENT((#4,#5));
#7=IFCPROJECT('0000000000000000000001',$,'Project',$,$,$,$,(#3),#6);
#8=IFCLOCALPLACEMENT($,#2);
#9=IFCDIRECTION((0.,0.,1.));
${body}
#21=IFCSHAPEREPRESENTATION(#3,'Body','SolidModel',(#20));
#22=IFCPRODUCTDEFINITIONSHAPE($,$,(#21));
#23=IFCBUILDINGELEMENTPROXY('0000000000000000000002',$,'Part',$,$,#8,#22,$,$);
${extra}
ENDSEC;
END-ISO-10303-21;`;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  从导入完成的模型读取可量测的几何和属性，导入异常应及时结束。
//Params: [IN] page 测试页面
//        [IN] source IFC 文本
//Result: 模型各轴跨度、表面积、有向体积、颜色及构件属性
async function inspect(page, source) {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  return page.evaluate(async text => {
    const engine = window.OV.Engine;
    const importer = new engine.ImporterIfc();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('IFC 导入未结束')), 6000);
      importer.Import('part.ifc', 'ifc', new TextEncoder().encode(text).buffer, {
        getDefaultMaterialColor: () => new engine.RGBColor(200, 200, 200),
        getDefaultLineMaterialColor: () => new engine.RGBColor(0, 0, 0),
        onSuccess: resolve, onError: () => reject(new Error(importer.GetErrorMessage())),
        onComplete: () => clearTimeout(timer),
      });
    });
    const model = importer.GetModel(), mesh = model.GetMesh(0);
    const size = ['x', 'y', 'z'].map(axis => {
      const coords = [];
      for (let i = 0; i < model.MeshCount(); ++i) {
        const part = model.GetMesh(i);
        for (let j = 0; j < part.VertexCount(); ++j) coords.push(part.GetVertex(j)[axis]);
      }
      return Math.max(...coords) - Math.min(...coords);
    });
    const properties = Array.from({length: mesh.PropertyGroupCount()}, (_, i) => mesh.GetPropertyGroup(i).properties).flat();
    const {r, g, b} = model.GetMaterial(mesh.GetTriangle(0).mat).color;
    return {size, area: engine.CalculateSurfaceArea(model), volume: engine.CalculateVolume(model), color: [r, g, b], properties};
  }, source);
}

test('IFC 展开时可用内存下降会停留在轮廓，恢复后补齐构件', async ({page}) => {
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  await page.evaluate(text => {
    const file = new File([text], 'part.ifc');
    window.reads = 0;
    window.available = 0;
    window.finished = window.modelViewer.openFile(file, file.name, {
      getAvailableMemory: () => ++window.reads === 1 ? 2 ** 32 : window.available
    });
  }, modelText('#19=IFCBLOCK(#2,2.,3.,4.);\n#20=IFCCSGSOLID(#19);'));
  await expect(page.locator('[data-overview="waiting"]')).toBeVisible();
  expect(await page.evaluate(() => window.modelViewerTest.getModelSummary())).toBeNull();
  const summary = await page.evaluate(async () => {
    window.available = 2 ** 32;
    await window.finished;
    return window.modelViewerTest.getModelSummary();
  });
  expect(summary.triangleCount).toBe(12);
  expect(summary.sceneBox.size).toEqual([2, 4, 3]);
  await expect(page.locator('[data-overview]')).toHaveCount(0);
});

for (const schema of ['IFC4X3_ADD2', 'IFC2X3']) {
  test(`${schema} 的 CSG 方块保留三轴尺寸`, async ({page}) => {
    const part = await inspect(page, modelText('#19=IFCBLOCK(#2,2.,3.,4.);\n#20=IFCCSGSOLID(#19);', schema));
    expect(part.size).toEqual([2, 4, 3]);
    expect(part.area).toBeCloseTo(52);
  });
}

test('椭圆拉伸体保留长短轴及高度', async ({page}) => {
  const part = await inspect(page, modelText(`#19=IFCELLIPSEPROFILEDEF(.AREA.,$,$,2.,1.);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`));
  expect(part.size[0]).toBeCloseTo(4);
  expect(part.size[1]).toBeCloseTo(4);
  expect(part.size[2]).toBeCloseTo(2);
});

test('空心扫掠圆管包含内外壁及两端环面', async ({page}) => {
  const part = await inspect(page, modelText(`#18=IFCCARTESIANPOINT((0.,0.,5.));
#19=IFCPOLYLINE((#1,#18));
#20=IFCSWEPTDISKSOLID(#19,1.,0.5,0.,1.);`));
  expect(part.size[0]).toBeCloseTo(2);
  expect(part.size[2]).toBeCloseTo(2);
  expect(part.area / (16.5 * Math.PI)).toBeCloseTo(1);
});

test('T 形截面的翼缘厚度独立于腹板厚度', async ({page}) => {
  const part = await inspect(page, modelText(`#19=IFCTSHAPEPROFILEDEF(.AREA.,$,$,4.,3.,0.5,1.,$,$,$,$,$);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`));
  expect(part.area).toBeCloseTo(2 * (3 + 3 * 0.5) + 14 * 4);
});

test('空文本属性不会阻塞首次导入或丢弃同组的有效值', async ({page}) => {
  const part = await inspect(page, modelText(`#19=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,2.,3.);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`, 'IFC2X3', `#30=IFCPROPERTYSINGLEVALUE('Comments',$,IFCTEXT($),$);
#31=IFCPROPERTYSINGLEVALUE('Code',$,IFCLABEL('A01'),$);
#32=IFCPROPERTYSET('0000000000000000000003',$,'Info',$,(#30,#31));
#33=IFCRELDEFINESBYPROPERTIES('0000000000000000000004',$,$,$,(#23),#32);`));
  expect(part.properties.map(p => p.value)).toEqual(['-', 'A01']);
  expect(part.area).toBeCloseTo(52);
});

test('非均匀映射省略第二比例时沿用第一比例', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCBLOCK(#2,2.,3.,4.);
#11=IFCSHAPEREPRESENTATION(#3,'Body','CSG',(#10));
#12=IFCREPRESENTATIONMAP(#2,#11);
#13=IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM($,$,#1,0.5,$,$,1.);
#20=IFCMAPPEDITEM(#12,#13);`, 'IFC4X3_ADD2'));
  expect(part.size).toEqual([1, 4, 1.5]);
});

test('椭圆上的坐标裁剪点按长短轴归一化后求参数角', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCCARTESIANPOINT((2.,0.));
#12=IFCCARTESIANPOINT((-1.7320508075688772,0.5));
#25=IFCDIRECTION((1.,0.));
#13=IFCAXIS2PLACEMENT2D(#10,#25);
#14=IFCELLIPSE(#13,2.,1.);
#15=IFCTRIMMEDCURVE(#14,(#11),(#12),.T.,.CARTESIAN.);
#16=IFCPOLYLINE((#12,#10,#11));
#17=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#16);
#18=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#15);
#19=IFCCOMPOSITECURVE((#17,#18),.F.);
#24=IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,#19);
#20=IFCEXTRUDEDAREASOLID(#24,#2,#9,1.);`, 'IFC2X3'));
  expect(part.size[0]).toBeCloseTo(2 + Math.sqrt(3));
  expect(part.size[2]).toBeCloseTo(1);
});

test('两条直线轴网的交点决定柱子相对另一个构件的位置', async ({page}) => {
  const part = await inspect(page, modelText('#20=IFCBLOCK(#2,1.,1.,1.);', 'IFC4X3_ADD2', `#30=IFCCARTESIANPOINT((0.,4.));
#31=IFCCARTESIANPOINT((10.,4.));
#32=IFCCARTESIANPOINT((3.,0.));
#33=IFCCARTESIANPOINT((3.,10.));
#34=IFCPOLYLINE((#30,#31));
#35=IFCPOLYLINE((#32,#33));
#36=IFCGRIDAXIS('A',#34,.T.);
#37=IFCGRIDAXIS('1',#35,.T.);
#38=IFCVIRTUALGRIDINTERSECTION((#36,#37),(0.,0.,0.));
#39=IFCGRIDPLACEMENT(#8,#38,$);
#40=IFCCOLUMN('0000000000000000000003',$,'Column',$,$,#39,#22,$,$);`));
  expect(part.size).toEqual([4, 1, 5]);
});

test('IFC4X1 里程定位计入起始里程、横向偏移和竖曲线高程', async ({page}) => {
  const part = await inspect(page, modelText('#20=IFCBLOCK(#2,1.,1.,1.);', 'IFC4X1', `#30=IFCCARTESIANPOINT((0.,0.));
#31=IFCLINESEGMENT2D(#30,0.,30.);
#32=IFCALIGNMENT2DHORIZONTALSEGMENT($,$,$,#31);
#33=IFCALIGNMENT2DHORIZONTAL(-10.,(#32));
#34=IFCALIGNMENT2DVERSEGPARABOLICARC($,$,$,-10.,30.,100.,0.1,50.,.F.);
#35=IFCALIGNMENT2DVERTICAL((#34));
#36=IFCALIGNMENTCURVE(#33,#35,$);
#37=IFCDISTANCEEXPRESSION(0.,-5.,$,$,.T.);
#38=IFCDIRECTION((0.,1.,0.));
#39=IFCORIENTATIONEXPRESSION(#38,#9);
#40=IFCLINEARPLACEMENT(#36,#37,#39,$);
#41=IFCBUILDINGELEMENTPROXY('0000000000000000000003',$,'Sign',$,$,#40,#22,$,$);`));
  expect(part.size).toEqual([11, 103, 6]);
});

test('按折线整体计参的复合扫掠不截掉末端弯钩', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((2.,0.,0.));
#11=IFCCARTESIANPOINT((4.,0.,0.));
#12=IFCPOLYLINE((#1,#10,#11));
#13=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#12);
#14=IFCCARTESIANPOINT((4.,1.,0.));
#15=IFCAXIS2PLACEMENT3D(#14,$,$);
#16=IFCCIRCLE(#15,1.);
#17=IFCTRIMMEDCURVE(#16,(IFCPARAMETERVALUE(4.71238898038469)),(IFCPARAMETERVALUE(6.283185307179586)),.T.,.PARAMETER.);
#18=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#17);
#19=IFCCOMPOSITECURVE((#13,#18),.F.);
#20=IFCSWEPTDISKSOLID(#19,0.1,$,0.,2.5707963267948966);`, 'IFC2X3'));
  expect(part.size[0]).toBeCloseTo(5.1);
  expect(part.size[2]).toBeCloseTo(1.1);
});

test('同一关系关联多个属性集时逐个保留属性', async ({page}) => {
  const part = await inspect(page, modelText('#20=IFCBLOCK(#2,1.,1.,1.);', 'IFC4', `#30=IFCPROPERTYSINGLEVALUE('Label',$,IFCLABEL('A'),$);
#31=IFCPROPERTYSINGLEVALUE('Label',$,IFCLABEL('B'),$);
#32=IFCPROPERTYSET('0000000000000000000003',$,'First',$,(#30));
#33=IFCPROPERTYSET('0000000000000000000004',$,'Second',$,(#31));
#34=IFCRELDEFINESBYPROPERTIES('0000000000000000000005',$,$,$,(#23),IFCPROPERTYSETDEFINITIONSET((#32,#33)));`));
  expect(part.properties.map(p => p.value)).toEqual(['A', 'B']);
});

test('布尔属性保留真和假两个确定值', async ({page}) => {
  const part = await inspect(page, modelText('#20=IFCBLOCK(#2,1.,1.,1.);', 'IFC4', `#30=IFCPROPERTYSINGLEVALUE('Exterior',$,IFCBOOLEAN(.F.),$);
#31=IFCPROPERTYSINGLEVALUE('Bearing',$,IFCBOOLEAN(.T.),$);
#32=IFCPROPERTYSET('0000000000000000000003',$,'Column',$,(#30,#31));
#33=IFCRELDEFINESBYPROPERTIES('0000000000000000000004',$,$,$,(#23),#32);`));
  expect(part.properties.map(p => p.value)).toEqual([false, true]);
});

test('圆弧同时带点和角度时遵守文件选定的坐标裁剪', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCCARTESIANPOINT((2.,0.));
#12=IFCCARTESIANPOINT((0.,2.));
#13=IFCAXIS2PLACEMENT2D(#10,$);
#14=IFCCIRCLE(#13,2.);
#15=IFCTRIMMEDCURVE(#14,(#11,IFCPARAMETERVALUE(0.)),(#12,IFCPARAMETERVALUE(90.)),.T.,.CARTESIAN.);
#16=IFCPOLYLINE((#12,#10,#11));
#17=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#16);
#18=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#15);
#19=IFCCOMPOSITECURVE((#17,#18),.F.);
#24=IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,#19);
#20=IFCEXTRUDEDAREASOLID(#24,#2,#9,1.);`, 'IFC2X3'));
  expect(part.size[0]).toBeCloseTo(2);
  expect(part.size[2]).toBeCloseTo(2);
  expect(part.area).toBeCloseTo(3 * Math.PI + 4, 1);
});

test('墙体材料的黑色剖面填充线不会覆盖实体表面颜色', async ({page}) => {
  const source = modelText(`#19=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,2.,3.);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`, 'IFC2X3', `#30=IFCMATERIAL('Concrete');
#31=IFCMATERIALLAYER(#30,0.3,.U.);
#32=IFCMATERIALLAYERSET((#31),'Wall');
#33=IFCMATERIALLAYERSETUSAGE(#32,.AXIS2.,.NEGATIVE.,0.);
#34=IFCCOLOURRGB($,0.,0.,0.);
#35=IFCCURVESTYLE($,$,$,#34);
#36=IFCFILLAREASTYLEHATCHING(#35,IFCPOSITIVELENGTHMEASURE(0.1),$,$,0.);
#37=IFCFILLAREASTYLE($,(#36));
#43=IFCPRESENTATIONSTYLEASSIGNMENT((#37));
#44=IFCSTYLEDITEM($,(#43),$);
#45=IFCSTYLEDREPRESENTATION(#3,$,$,(#44));
#46=IFCMATERIALDEFINITIONREPRESENTATION($,$,(#45),#30);
#47=IFCRELASSOCIATESMATERIAL('0000000000000000000003',$,$,$,(#23),#33);
#38=IFCCOLOURRGB($,1.,1.,1.);
#39=IFCSURFACESTYLERENDERING(#38,0.,IFCNORMALISEDRATIOMEASURE(0.81),$,$,$,$,$,.NOTDEFINED.);
#40=IFCSURFACESTYLE('Paint',.BOTH.,(#39));
#41=IFCPRESENTATIONSTYLEASSIGNMENT((#40));
#42=IFCSTYLEDITEM(#20,(#41),$);
#48=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.,4.);
#49=IFCEXTRUDEDAREASOLID(#48,#2,#9,2.);
#50=IFCSHAPEREPRESENTATION(#3,'Body','SweptSolid',(#49));
#51=IFCPRODUCTDEFINITIONSHAPE($,$,(#50));
#52=IFCOPENINGELEMENT('0000000000000000000004',$,'Door',$,$,#8,#51,$);
#53=IFCRELVOIDSELEMENT('0000000000000000000005',$,$,$,#23,#52);`).replace('IFCBUILDINGELEMENTPROXY(', 'IFCWALLSTANDARDCASE(').replace('#8,#22,$,$);', '#8,#22,$);');
  const part = await inspect(page, source);
  expect(part.color).toEqual([255, 255, 255]);
});

test('墙体连续扣除两个贯通洞口后保留两侧墙面和洞壁', async ({page}) => {
  const part = await inspect(page, modelText(`#19=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,6.,1.);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`, 'IFC2X3', `#30=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.,2.);
#31=IFCEXTRUDEDAREASOLID(#30,#2,#9,2.);
#32=IFCSHAPEREPRESENTATION(#3,'Body','SweptSolid',(#31));
#33=IFCPRODUCTDEFINITIONSHAPE($,$,(#32));
#34=IFCCARTESIANPOINT((-1.5,0.,1.));
#35=IFCCARTESIANPOINT((1.5,0.,1.));
#36=IFCAXIS2PLACEMENT3D(#34,$,$);
#37=IFCAXIS2PLACEMENT3D(#35,$,$);
#38=IFCLOCALPLACEMENT(#8,#36);
#39=IFCLOCALPLACEMENT(#8,#37);
#40=IFCOPENINGELEMENT('0000000000000000000003',$,'Left',$,$,#38,#33,$);
#41=IFCOPENINGELEMENT('0000000000000000000004',$,'Right',$,$,#39,#33,$);
#42=IFCRELVOIDSELEMENT('0000000000000000000005',$,$,$,#23,#40);
#43=IFCRELVOIDSELEMENT('0000000000000000000006',$,$,$,#23,#41);`));
  expect(part.area).toBeCloseTo(68 + 2 * (6 - 4));
});

test('周期 B 样条围成的平面保留四个轴向极值及封口面积', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((3.,0.,0.));
#11=IFCCARTESIANPOINT((0.,3.,0.));
#12=IFCCARTESIANPOINT((-3.,0.,0.));
#13=IFCCARTESIANPOINT((0.,-3.,0.));
#14=IFCCARTESIANPOINT((0.,2.,0.));
#15=IFCVERTEXPOINT(#14);
#16=IFCBSPLINECURVEWITHKNOTS(3,(#10,#11,#12,#13,#10,#11,#12),.UNSPECIFIED.,.T.,.F.,(1,1,1,1,1,1,1,1,1,1,1),(-7.,-6.,-5.,-4.,-3.,-2.,-1.,0.,1.,2.,3.),.UNSPECIFIED.);
#17=IFCEDGECURVE(#15,#15,#16,.T.);
#18=IFCORIENTEDEDGE(*,*,#17,.T.);
#19=IFCEDGELOOP((#18));
#24=IFCFACEOUTERBOUND(#19,.T.);
#25=IFCPLANE(#2);
#26=IFCADVANCEDFACE((#24),#25,.T.);
#27=IFCOPENSHELL((#26));
#20=IFCSHELLBASEDSURFACEMODEL((#27));`, 'IFC4X3_ADD2'));
  expect(part.size[0]).toBeCloseTo(4, 3);
  expect(part.size[2]).toBeCloseTo(4, 3);
  expect(part.area).toBeCloseTo(12.2, 1);
});

test('椭圆边由端点和 SameSense 确定弧段，不按圆的极角裁剪', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCELLIPSE(#2,4.,1.);
#11=IFCCARTESIANPOINT((3.464101615137755,0.5,0.));
#12=IFCCARTESIANPOINT((-3.464101615137755,0.5,0.));
#13=IFCVERTEXPOINT(#11);
#14=IFCVERTEXPOINT(#12);
#15=IFCEDGECURVE(#13,#14,#10,.T.);
#16=IFCORIENTEDEDGE(*,*,#15,.T.);
#17=IFCPOLYLINE((#12,#11));
#18=IFCEDGECURVE(#14,#13,#17,.T.);
#19=IFCORIENTEDEDGE(*,*,#18,.T.);
#24=IFCEDGELOOP((#16,#19));
#25=IFCFACEOUTERBOUND(#24,.T.);
#26=IFCPLANE(#2);
#27=IFCADVANCEDFACE((#25),#26,.T.);
#28=IFCCLOSEDSHELL((#27));
#20=IFCADVANCEDBREP(#28);`));
  expect(part.size[0]).toBeCloseTo(4 * Math.sqrt(3));
  expect(part.size[2]).toBeCloseTo(0.5);
});

test('圆形路径的空心管按起止参数生成四分之一弯管', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCCIRCLE(#2,4.);
#20=IFCSWEPTDISKSOLID(#10,0.5,0.25,0.,1.5707963267948966);`, 'IFC2X3').replace(".LENGTHUNIT.,$", ".LENGTHUNIT.,.MILLI."));
  expect(part.size[0] * 1000).toBeCloseTo(4.5, 1);
  expect(part.size[2] * 1000).toBeCloseTo(4.5, 1);
  expect(part.size[1] * 1000).toBeCloseTo(1);
});

test('钢筋全长复合路径按直线与圆弧各自的参数求值', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCDIRECTION((1.,0.,0.));
#11=IFCVECTOR(#10,1.);
#12=IFCLINE(#1,#11);
#13=IFCTRIMMEDCURVE(#12,(IFCPARAMETERVALUE(0.)),(IFCPARAMETERVALUE(4.)),.T.,.PARAMETER.);
#14=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#13);
#15=IFCCARTESIANPOINT((4.,2.,0.));
#16=IFCAXIS2PLACEMENT3D(#15,#9,#10);
#17=IFCCIRCLE(#16,2.);
#18=IFCTRIMMEDCURVE(#17,(IFCPARAMETERVALUE(4.71238898038469)),(IFCPARAMETERVALUE(6.283185307179586)),.T.,.PARAMETER.);
#19=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#18);
#24=IFCCOMPOSITECURVE((#14,#19),.F.);
#20=IFCSWEPTDISKSOLID(#24,0.1,$,0.,5.5707963267948966);`, 'IFC2X3').replace(".LENGTHUNIT.,$", ".LENGTHUNIT.,.MILLI."));
  expect(part.size[0] * 1000).toBeCloseTo(6.1, 1);
  expect(part.size[2] * 1000).toBeCloseTo(2.1, 1);
});

test('旧版钢筋折线的零到一参数保留弯钩后的直段', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((1.,0.,0.));
#11=IFCCARTESIANPOINT((1.,0.,4.));
#12=IFCPOLYLINE((#1,#10,#11));
#20=IFCSWEPTDISKSOLID(#12,0.05,$,0.,1.);`, 'IFC2X3').replace('IFCBUILDINGELEMENTPROXY', 'IFCREINFORCINGBAR')
    .replace('#8,#22,$,$);', '#8,#22,$,$,0.1,$,$,.NOTDEFINED.,$);'));
  expect(part.size[1]).toBeCloseTo(4.05);
});

test('毫米墙体扣除等宽窗洞后不残留共面薄片', async ({page}) => {
  // 先读实体表再确定网格公差，调整公差不能重开文件。
  await page.route('**/web-ifc-api-browser.js*', async route => {
    const response = await route.fetch();
    await route.fulfill({response, body: await response.text() + `
      window.ifcOpens = 0;
      for (const method of ['OpenModel', 'OpenModelFromCallback']) {
        const original = WebIFC.IfcAPI.prototype[method];
        WebIFC.IfcAPI.prototype[method] = function (...args) {
          window.ifcOpens++;
          return original.apply(this, args);
        };
      }`});
  });
  const part = await inspect(page, readFileSync(new URL('../fixtures/ifc-window.ifc', import.meta.url), 'utf8'));
  expect(await page.evaluate(() => window.ifcOpens)).toBe(1);
  const area = 2 * (4.99 * 3.64 - 2.8 ** 2) + 0.2 * (2 * (4.99 + 3.64) + 4 * 2.8);
  expect(part.area).toBeCloseTo(area, 2);
});

test('毫米圆弧墙经过两次半空间裁剪后保留内外侧面', async ({page}) => {
  const part = await inspect(page, readFileSync(new URL('../fixtures/ifc-arc.ifc', import.meta.url), 'utf8'));
  expect(part.size[1]).toBeCloseTo(1.72533, 4);
  expect(part.area).toBeGreaterThan(16);
  expect(part.area).toBeLessThan(18);
});

test('项目的可选字段以星号省略时仍按末尾单位读取毫米尺寸', async ({page}) => {
  const text = modelText('#20=IFCBLOCK(#2,1000.,2000.,3000.);', 'IFC2X3')
    .replace(".LENGTHUNIT.,$", ".LENGTHUNIT.,.MILLI.").replace("'Project',$,$,", "'Project',*,*,");
  expect((await inspect(page, text)).size).toEqual([1, 3, 2]);
});

test('纵坡扫掠按水平里程截取区间，抛物线高程只叠加一次', async ({page}) => {
  const route = `#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCDIRECTION((1.,0.));
#12=IFCVECTOR(#11,1.);
#13=IFCLINE(#10,#12);
#14=IFCAXIS2PLACEMENT2D(#10,#11);
#15=IFCCURVESEGMENT(.CONTINUOUS.,#14,IFCLENGTHMEASURE(0.),IFCLENGTHMEASURE(400.),#13);
#16=IFCCOMPOSITECURVE((#15),.F.);
#17=IFCCARTESIANPOINT((0.,119.));
#18=IFCDIRECTION((1.,0.01));
#19=IFCAXIS2PLACEMENT2D(#17,#18);
#24=IFCPOLYNOMIALCURVE(#14,(0.,1.),(119.,0.01,-2.5E-05),$);
#25=IFCCURVESEGMENT(.CONTINUOUS.,#19,IFCLENGTHMEASURE(0.),IFCLENGTHMEASURE(400.00666656665),#24);
#26=IFCGRADIENTCURVE((#25),.F.,#16,$);
#27=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.,3.);
#20=IFCFIXEDREFERENCESWEPTAREASOLID(#27,$,#26,IFCLENGTHMEASURE(100.),IFCLENGTHMEASURE(300.),#9);`;
  const part = await inspect(page, modelText(route, 'IFC4X3_ADD2'));
  expect(part.size[0]).toBeCloseTo(200, 1);
  expect(part.size[1]).toBeCloseTo(1.25, 2);
  expect(part.size[2]).toBeCloseTo(3, 2);
});

test('分段参考曲线扫掠保留封闭截面并随横坡转动', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCDIRECTION((1.,0.));
#12=IFCVECTOR(#11,1.);
#13=IFCLINE(#10,#12);
#14=IFCAXIS2PLACEMENT2D(#10,#11);
#15=IFCCURVESEGMENT(.CONTINUOUS.,#14,IFCLENGTHMEASURE(0.),IFCLENGTHMEASURE(20.),#13);
#16=IFCCOMPOSITECURVE((#15),.F.);
#17=IFCGRADIENTCURVE((#15),.F.,#16,$);
#18=IFCDIRECTION((1.,0.,0.));
#19=IFCAXIS2PLACEMENT3D(#1,#9,#18);
#24=IFCCURVESEGMENT(.CONTINUOUS.,#19,IFCLENGTHMEASURE(0.),IFCLENGTHMEASURE(20.),#13);
#25=IFCCARTESIANPOINT((20.,0.,0.));
#26=IFCDIRECTION((0.,0.6,0.8));
#27=IFCAXIS2PLACEMENT3D(#25,#26,#18);
#28=IFCCURVESEGMENT(.DISCONTINUOUS.,#27,IFCLENGTHMEASURE(0.),IFCLENGTHMEASURE(0.),#13);
#29=IFCSEGMENTEDREFERENCECURVE((#24,#28),.F.,#17,$);
#30=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,3.,0.5);
#20=IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID(#30,$,#29,$,$,#9);`, 'IFC4X3_ADD2'));
  expect(part.size[0]).toBeCloseTo(20);
  // 末端截面宽度为竖向边、横向边在水平方向的投影之和。
  expect(part.size[2]).toBeCloseTo(3 * 0.6 + 0.5 * 0.8);
  expect(part.area).toBeGreaterThan(142);
  // 横坡只绕轴线转动，不能因侧面三角剖分给矩形增加材料。
  expect(part.volume).toBeCloseTo(20 * 3 * 0.5, 1);
});

test('直边楼板多次半空间裁剪后表面积与文件工程量一致', async ({page}) => {
  const part = await inspect(page, readFileSync(new URL('../fixtures/ifc-slab.ifc', import.meta.url), 'utf8'));
  expect(part.area).toBeCloseTo(20.7006927436242, 4);
});

for (const [kind, profile, area, corners] of [
  ['T', 'IFCTSHAPEPROFILEDEF(.AREA.,$,$,4.,3.,0.5,1.,0.5,$,$,$,$)', 4.5, 2],
  ['I', 'IFCISHAPEPROFILEDEF(.AREA.,$,$,3.,4.,0.5,1.,0.5,$,$)', 7, 4],
  ['L', 'IFCLSHAPEPROFILEDEF(.AREA.,$,$,4.,3.,0.5,0.5,$,$)', 3.25, 1],
]) {
  test(kind + ' 型钢的内圆角保留四分之一圆弧以外的材料', async ({page}) => {
    const part = await inspect(page, modelText(`#19=${profile};
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`));
    expect(part.volume).toBeCloseTo(4 * (area + corners * 0.5 ** 2 * (1 - Math.PI / 4)), 2);
  });
}

test('共用同一几何的镜像和普通实例均保持法线朝外', async ({page}) => {
  const part = await inspect(page, modelText(`#10=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,2.,3.);
#11=IFCEXTRUDEDAREASOLID(#10,#2,#9,4.);
#12=IFCSHAPEREPRESENTATION(#3,'Body','SweptSolid',(#11));
#13=IFCREPRESENTATIONMAP(#2,#12);
#14=IFCDIRECTION((0.,1.,0.));
#15=IFCDIRECTION((1.,0.,0.));
#16=IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM(#14,#15,#1,1.25,#9,1.,1.);
#20=IFCMAPPEDITEM(#13,#16);
#17=IFCCARTESIANPOINT((10.,0.,0.));
#18=IFCCARTESIANTRANSFORMATIONOPERATOR3DNONUNIFORM($,$,#17,1.25,$,1.,1.);
#19=IFCMAPPEDITEM(#13,#18);`).replace('(#20));', '(#20,#19));'));
  expect(part.volume).toBeCloseTo(2 * 2 * 3 * 4 * 1.25);
});

const sectionRoute = `#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCDIRECTION((1.,0.));
#12=IFCVECTOR(#11,1.);
#13=IFCLINE(#10,#12);
#14=IFCAXIS2PLACEMENT2D(#10,#11);
#15=IFCCURVESEGMENT(.CONTINUOUS.,#14,IFCLENGTHMEASURE(0.),IFCLENGTHMEASURE(20.),#13);
#16=IFCCOMPOSITECURVE((#15),.F.);
#17=IFCGRADIENTCURVE((#15),.F.,#16,$);
#18=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(0.),0.,0.,$,#17);
#19=IFCAXIS2PLACEMENTLINEAR(#18,$,$);
#24=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(10.),2.,0.,$,#17);
#25=IFCAXIS2PLACEMENTLINEAR(#24,$,$);
#26=IFCPOINTBYDISTANCEEXPRESSION(IFCLENGTHMEASURE(20.),0.,0.,$,#17);
#27=IFCAXIS2PLACEMENTLINEAR(#26,$,$);`;

test('水平分段实体按里程插值宽度并保留中间截面的横向偏移', async ({page}) => {
  const part = await inspect(page, modelText(sectionRoute + `
#28=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,2.,1.);
#29=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,4.,1.);
#20=IFCSECTIONEDSOLIDHORIZONTAL(#17,(#28,#29,#28),(#19,#25,#27));`, 'IFC4X3_ADD2'));
  expect(part.size[2]).toBeCloseTo(5);
  expect(part.volume).toBeCloseTo(60);
});

test('有纵坡时默认截面垂直于路线切向，里程仍按水平距离取值', async ({page}) => {
  const slope = sectionRoute.replace('#17=IFCGRADIENTCURVE((#15)', `#30=IFCDIRECTION((0.8,0.6));
#31=IFCAXIS2PLACEMENT2D(#10,#30);
#32=IFCCURVESEGMENT(.CONTINUOUS.,#31,IFCLENGTHMEASURE(0.),IFCLENGTHMEASURE(25.),#13);
#17=IFCGRADIENTCURVE((#32)`);
  const part = await inspect(page, modelText(slope + `
#28=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,2.,1.);
#20=IFCSECTIONEDSOLIDHORIZONTAL(#17,(#28,#28),(#19,#27));`, 'IFC4X3_ADD2'));
  expect(part.volume).toBeCloseTo(2 * 1 * 25);
  expect(part.size[0]).toBeCloseTo(20.6);
  expect(part.size[1]).toBeCloseTo(15.8);
});

test('分段曲面按展开宽度累加并连接各站的同名横断点', async ({page}) => {
  const part = await inspect(page, modelText(sectionRoute + `
#28=IFCCARTESIANPOINT((3.,0.));
#29=IFCOPENCROSSPROFILEDEF(.CURVE.,$,.T.,(3.,3.),(0.,0.),('L','C','R'),#28);
#30=IFCCARTESIANPOINT((4.,0.));
#31=IFCOPENCROSSPROFILEDEF(.CURVE.,$,.T.,(4.,4.),(0.,0.),('L','C','R'),#30);
#20=IFCSECTIONEDSURFACE(#17,(#19,#25,#27),(#29,#31,#31));`, 'IFC4X3_ADD2'));
  expect(part.area).toBeCloseTo(150);
  expect(part.size[2]).toBeCloseTo(10);
});

test('连续钢筋相邻弧段端点有微小间隙时不生成折返面', async ({page}) => {
  const text = modelText(`#31=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#32);
#32=IFCTRIMMEDCURVE(#33,(IFCPARAMETERVALUE(0.)),(IFCPARAMETERVALUE(10.4371052771108)),.T.,.PARAMETER.);
#33=IFCLINE(#1,#34);
#34=IFCVECTOR(#35,1.);
#35=IFCDIRECTION((-0.609155825012604,0.0338196248628264,-0.792329107017628));
#36=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#37);
#37=IFCTRIMMEDCURVE(#38,(IFCPARAMETERVALUE(0.)),(IFCPARAMETERVALUE(0.341583423649392)),.T.,.PARAMETER.);
#38=IFCCIRCLE(#39,84.5);
#39=IFCAXIS2PLACEMENT3D(#40,#41,#42);
#40=IFCCARTESIANPOINT((60.526336426237,-3.43680736457152,-59.853041865043));
#41=IFCDIRECTION((-0.0561477224475746,-0.998422320385019,0.000550836585670598));
#42=IFCDIRECTION((-0.791060436450442,0.0448230201027517,0.610093667195214));
#43=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#44);
#44=IFCTRIMMEDCURVE(#45,(IFCPARAMETERVALUE(0.)),(IFCPARAMETERVALUE(0.314114288429841)),.T.,.PARAMETER.);
#45=IFCCIRCLE(#46,66.5);
#46=IFCAXIS2PLACEMENT3D(#47,#48,#49);
#47=IFCCARTESIANPOINT((43.4605632520088,1.26923076946147,-54.2246421073107));
#48=IFCDIRECTION((-0.00266891400632271,-0.999854452117693,-0.0168508598728632));
#49=IFCDIRECTION((-0.951067026676371,-0.00266853506278798,0.308973121306024));
#30=IFCCOMPOSITECURVE((#31,#36,#43),.F.);
#20=IFCSWEPTDISKSOLID(#30,5.,$,0.,11.092802989190033);`, 'IFC2X3')
    .replace('.LENGTHUNIT.,$', '.LENGTHUNIT.,.MILLI.').replace('IFCBUILDINGELEMENTPROXY', 'IFCREINFORCINGBAR')
    .replace('#8,#22,$,$);', '#8,#22,$,$,10.,$,$,.NOTDEFINED.,$);');
  const part = await inspect(page, text);
  const length = 10.4371052771108 + 84.5 * 0.341583423649392 + 66.5 * 0.314114288429841;
  expect(part.volume * 1e9 / (Math.PI * 25 * length)).toBeCloseTo(1, 1);
  expect(part.area * 1e6 / (Math.PI * 10 * (length + 5))).toBeCloseTo(1, 1);
});

test('型钢单位的派生量纲写成空值时仍按项目毫米单位加载', async ({page}) => {
  const source = modelText(`#19=IFCISHAPEPROFILEDEF(.AREA.,$,$,110.,220.,5.9,9.2,12.,$,$);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,2000.);`, 'IFC4X3_ADD2')
    .replace('IFCSIUNIT(*,.LENGTHUNIT.,$', 'IFCSIUNIT($,.LENGTHUNIT.,.MILLI.')
    .replace('IFCSIUNIT(*,.PLANEANGLEUNIT.', 'IFCSIUNIT($,.PLANEANGLEUNIT.');
  const part = await inspect(page, source);
  expect(part.size[0]).toBeCloseTo(0.11, 5);
  expect(part.size[1]).toBeCloseTo(2, 5);
  expect(part.size[2]).toBeCloseTo(0.22, 5);
});

test('多面体洞口的微斜背面与墙面之间保留薄层', async ({page}) => {
  const points = [[-1,-0.6],[1,-0.6],[1,0.499903],[-1,0.499857]];
  const sides = [[3,2,1,0],[4,5,6,7],[0,1,5,4],[1,2,6,5],[2,3,7,6],[3,0,4,7]];
  const vertices = [1,3].flatMap((z,k) => points.map(([x,y],i) =>
    `#${100+4*k+i}=IFCCARTESIANPOINT((${x}.,${y},${z}.));`));
  const faces = sides.map((ids,i) => `#${110+i}=IFCPOLYLOOP((${ids.map(j=>'#'+(100+j)).join(',')}));
#${120+i}=IFCFACEOUTERBOUND(#${110+i},.T.);
#${130+i}=IFCFACE((#${120+i}));`);
  const part = await inspect(page, modelText(`#19=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,4.,1.);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`, 'IFC4', `${vertices.join('\n')}
${faces.join('\n')}
#30=IFCCLOSEDSHELL((#130,#131,#132,#133,#134,#135));
#31=IFCFACETEDBREP(#30);
#32=IFCSHAPEREPRESENTATION(#3,'Body','Brep',(#31));
#33=IFCPRODUCTDEFINITIONSHAPE($,$,(#32));
#34=IFCOPENINGELEMENT('0000000000000000000003',$,'Pocket',$,$,#8,#33,$,.OPENING.);
#35=IFCRELVOIDSELEMENT('0000000000000000000004',$,$,$,#23,#34);`));
  expect(part.area).toBeCloseTo(48 + 8 * 0.99988, 2);
});

//////////////////////////////////////////////////////////////////////////
//Desc:  组合四条有向边限定的高级曲面，分别验证不同基面与边界的关系。
//Params: [IN] geometry 四个顶点坐标 #10 至 #13、边线 #36 至 #39 和基面 #53
//        [IN] reverseLast 最后一条边是否逆向经过
//Result: 仅含该面的 IFC 模型文本
function boundedFace(geometry, reverseLast = true) {
  const last = reverseLast ? '#14,#17' : '#17,#14';
  return modelText(`${geometry}
#14=IFCVERTEXPOINT(#10);
#15=IFCVERTEXPOINT(#11);
#16=IFCVERTEXPOINT(#12);
#17=IFCVERTEXPOINT(#13);
#40=IFCEDGECURVE(#14,#15,#36,.T.);
#41=IFCEDGECURVE(#15,#16,#37,.T.);
#42=IFCEDGECURVE(#17,#16,#38,.T.);
#43=IFCEDGECURVE(${last},#39,.T.);
#44=IFCORIENTEDEDGE(*,*,#40,.T.);
#45=IFCORIENTEDEDGE(*,*,#41,.T.);
#46=IFCORIENTEDEDGE(*,*,#42,.F.);
#47=IFCORIENTEDEDGE(*,*,#43,${reverseLast ? '.F.' : '.T.'});
#48=IFCEDGELOOP((#44,#45,#46,#47));
#49=IFCFACEOUTERBOUND(#48,.T.);
#54=IFCADVANCEDFACE((#49),#53,.T.);
#55=IFCCLOSEDSHELL((#54));
#20=IFCADVANCEDBREP(#55);`);
}

test('四条圆弧限定的弯管旋转面按转轴扫过指定角度', async ({page}) => {
  const part = await inspect(page, boundedFace(`#10=IFCCARTESIANPOINT((5.,0.,0.));
#11=IFCCARTESIANPOINT((0.,5.,0.));
#12=IFCCARTESIANPOINT((0.,3.,0.));
#13=IFCCARTESIANPOINT((3.,0.,0.));
#30=IFCDIRECTION((1.,0.,0.));
#31=IFCDIRECTION((0.,1.,0.));
#32=IFCCARTESIANPOINT((0.,4.,0.));
#33=IFCCARTESIANPOINT((4.,0.,0.));
#34=IFCAXIS2PLACEMENT3D(#32,#30,#31);
#35=IFCAXIS2PLACEMENT3D(#33,#31,#30);
#36=IFCCIRCLE(#2,5.);
#37=IFCCIRCLE(#34,1.);
#38=IFCCIRCLE(#2,3.);
#39=IFCCIRCLE(#35,1.);
#50=IFCAXIS1PLACEMENT(#1,#9);
#51=IFCTRIMMEDCURVE(#39,(#13),(#10),.T.,.CARTESIAN.);
#52=IFCARBITRARYCLOSEDPROFILEDEF(.CURVE.,$,#51);
#53=IFCSURFACEOFREVOLUTION(#52,$,#50);`, false));
  expect(part.size[1]).toBeCloseTo(1, 2);
  expect(part.area / (2 * Math.PI ** 2)).toBeCloseTo(1, 2);
});

test('拉伸曲面以空间边界限定位置和深度，不直接绘制局部母线和名义深度', async ({page}) => {
  const part = await inspect(page, boundedFace(`#10=IFCCARTESIANPOINT((11.,0.,0.));
#11=IFCCARTESIANPOINT((10.,1.,0.));
#12=IFCCARTESIANPOINT((10.,1.,2.));
#13=IFCCARTESIANPOINT((11.,0.,2.));
#30=IFCCARTESIANPOINT((11.,1.,0.));
#31=IFCCARTESIANPOINT((11.,1.,2.));
#32=IFCCARTESIANPOINT((10.,0.,0.));
#33=IFCCARTESIANPOINT((1.,0.,0.));
#34=IFCCARTESIANPOINT((1.,1.,0.));
#35=IFCCARTESIANPOINT((0.,1.,0.));
#36=IFCRATIONALBSPLINECURVEWITHKNOTS(2,(#10,#30,#11),.UNSPECIFIED.,.F.,.U.,(3,3),(0.,1.),.UNSPECIFIED.,(1.,0.70710678118655,1.));
#38=IFCRATIONALBSPLINECURVEWITHKNOTS(2,(#13,#31,#12),.UNSPECIFIED.,.F.,.U.,(3,3),(0.,1.),.UNSPECIFIED.,(1.,0.70710678118655,1.));
#56=IFCVECTOR(#9,1.);
#37=IFCLINE(#11,#56);
#39=IFCLINE(#10,#56);
#50=IFCAXIS2PLACEMENT3D(#32,$,$);
#51=IFCRATIONALBSPLINECURVEWITHKNOTS(2,(#33,#34,#35),.UNSPECIFIED.,.F.,.U.,(3,3),(0.,1.),.UNSPECIFIED.,(1.,0.70710678118655,1.));
#52=IFCARBITRARYOPENPROFILEDEF(.CURVE.,$,#51);
#53=IFCSURFACEOFLINEAREXTRUSION(#52,#50,#9,6.);`));
  expect(part.size[1]).toBeCloseTo(2, 3);
  expect(part.area).toBeCloseTo(Math.PI, 2);
});

test('圆柱面的倾斜样条切口只保留实际边界之间的曲面', async ({page}) => {
  const part = await inspect(page, boundedFace(`#10=IFCCARTESIANPOINT((1.,0.,0.));
#11=IFCCARTESIANPOINT((-1.,0.,0.));
#12=IFCCARTESIANPOINT((-1.,0.,2.));
#13=IFCCARTESIANPOINT((1.,0.,2.));
#30=IFCCARTESIANPOINT((1.,1.,3.));
#31=IFCCARTESIANPOINT((0.,1.,3.));
#32=IFCCARTESIANPOINT((-1.,1.,3.));
#36=IFCCIRCLE(#2,1.);
#38=IFCRATIONALBSPLINECURVEWITHKNOTS(2,(#13,#30,#31,#32,#12),.UNSPECIFIED.,.F.,.U.,(3,2,3),(0.,0.5,1.),.UNSPECIFIED.,(1.,0.70710678118655,1.,0.70710678118655,1.));
#56=IFCVECTOR(#9,1.);
#37=IFCLINE(#11,#56);
#39=IFCLINE(#10,#56);
#53=IFCCYLINDRICALSURFACE(#2,1.);`));
  expect(part.size[1]).toBeCloseTo(3, 3);
  expect(part.area / (2 * Math.PI + 2)).toBeCloseTo(1, 2);
});

test('IfcSweptDiskSolidPolygonal 无论是否指定倒角半径均能生成圆管网格', async ({page}) => {
  const polyline = `#10=IFCCARTESIANPOINT((0.,0.,0.));
#11=IFCCARTESIANPOINT((4.,0.,0.));
#12=IFCCARTESIANPOINT((4.,3.,0.));
#19=IFCPOLYLINE((#10,#11,#12));`;
  const sharp = await inspect(page, modelText(`${polyline}
#20=IFCSWEPTDISKSOLIDPOLYGONAL(#19,0.2,$,$,$,$);`));
  expect(sharp.size[0]).toBeCloseTo(4.2, 2);
  expect(sharp.size[1]).toBeCloseTo(0.4, 2);
  expect(sharp.size[2]).toBeCloseTo(3.2, 2);
  expect(sharp.area).toBeGreaterThan(8.5);

  const filleted = await inspect(page, modelText(`${polyline}
#20=IFCSWEPTDISKSOLIDPOLYGONAL(#19,0.2,$,$,$,0.6);`));
  expect(filleted.size[0]).toBeCloseTo(4.2, 2);
  expect(filleted.size[2]).toBeCloseTo(3.2, 2);
  // 拐角圆弧比直角路径更短，表面积相应略小。
  expect(filleted.area).toBeGreaterThan(8.0);
  expect(filleted.area).toBeLessThan(sharp.area);
});

test('IFC4 的 IfcGridPlacement 省略父定位时继承所属 IfcGrid 的空间偏移', async ({page}) => {
  const source = modelText(`#19=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,1.,1.);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,4.);`, 'IFC4', `#30=IFCCARTESIANPOINT((10.,20.,5.));
#31=IFCAXIS2PLACEMENT3D(#30,$,$);
#32=IFCLOCALPLACEMENT($,#31);
#33=IFCCARTESIANPOINT((0.,0.));
#34=IFCCARTESIANPOINT((10.,0.));
#35=IFCCARTESIANPOINT((0.,10.));
#36=IFCCARTESIANPOINT((6.,0.));
#37=IFCCARTESIANPOINT((6.,10.));
#38=IFCPOLYLINE((#33,#34));
#39=IFCPOLYLINE((#33,#35));
#40=IFCPOLYLINE((#36,#37));
#41=IFCGRIDAXIS('A',#38,.T.);
#42=IFCGRIDAXIS('1',#39,.T.);
#43=IFCGRIDAXIS('2',#40,.T.);
#44=IFCGRID('0000000000000000000003',$,'Grid',$,$,#32,$,(#41),(#42,#43),$,$);
#45=IFCVIRTUALGRIDINTERSECTION((#41,#42),(0.,0.,0.));
#46=IFCVIRTUALGRIDINTERSECTION((#41,#43),(0.,0.,0.));
#47=IFCGRIDPLACEMENT(#45,$);
#48=IFCGRIDPLACEMENT(#46,$);
#49=IFCSHAPEREPRESENTATION(#3,'Body','SweptSolid',(#20));
#50=IFCPRODUCTDEFINITIONSHAPE($,$,(#49));
#51=IFCCOLUMN('0000000000000000000004',$,'Col1',$,$,#47,#50,$,$);
#52=IFCCOLUMN('0000000000000000000005',$,'Col2',$,$,#48,#50,$,$);`)
    .replace('#23=IFCBUILDINGELEMENTPROXY(', '#99=IFCCARTESIANPOINT((10.,20.,5.));\n#100=IFCAXIS2PLACEMENT3D(#99,$,$);\n#101=IFCLOCALPLACEMENT($,#100);\n#23=IFCBUILDINGELEMENTPROXY(')
    .replace('$,$,#8,#22', '$,$,#101,#22');
  const part = await inspect(page, source);
  // 两根立柱在轴网坐标下相距 6 米，且与位于 (10,20,5) 的基准件共享同一偏移原点。
  expect(part.size[0]).toBeCloseTo(7, 3);
  expect(part.size[1]).toBeCloseTo(4, 3);
  expect(part.size[2]).toBeCloseTo(1, 3);
});

test('半空间裁剪平面原点沿斜平面偏移数亿单位时仍准确裁剪拉伸体', async ({page}) => {
  const part = await inspect(page, readFileSync(new URL('../fixtures/ifc-far-plane-beam.ifc', import.meta.url), 'utf8'));
  // 文件自带 IfcOpenShell 工程量：表面积 0.02150296 m²，体积 1.980652e-5 m³。
  expect(part.area).toBeCloseTo(0.021503, 5);
  expect(part.volume).toBeCloseTo(0.00001981, 6);
  expect(part.size[0]).toBeCloseTo(0.1, 3);
  expect(part.size[1]).toBeCloseTo(0.343, 3);
  expect(part.size[2]).toBeCloseTo(0.1414, 3);
});

test('IfcCShapeProfileDef、IfcZShapeProfileDef 与 IfcTrapeziumProfileDef 按 ISO 16739 尺寸和中心定位生成实体', async ({page}) => {
  const cPart = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCAXIS2PLACEMENT2D(#10,$);
#19=IFCCSHAPEPROFILEDEF(.AREA.,$,#11,5.,2.5,0.5,1.,0.2,$);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,2.);`, 'IFC2X3'));
  expect(cPart.size[0]).toBeCloseTo(2.5, 2);
  expect(cPart.size[1]).toBeCloseTo(2.0, 2);
  expect(cPart.size[2]).toBeCloseTo(5.0, 2);
  expect(cPart.volume).toBeGreaterThan(8);

  const zPart = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCAXIS2PLACEMENT2D(#10,$);
#19=IFCZSHAPEPROFILEDEF(.AREA.,$,#11,5.,2.5,0.5,0.5,0.2,0.2);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,2.);`, 'IFC2X3'));
  // ISO 16739：Z 型钢总宽为 2 * FlangeWidth = 5.0。
  expect(zPart.size[0]).toBeCloseTo(5.0, 2);
  expect(zPart.size[1]).toBeCloseTo(2.0, 2);
  expect(zPart.size[2]).toBeCloseTo(5.0, 2);

  // 两个梯形共用 Y 方向间距，检查 TopXOffset=3 时包围盒居中使得整体 X 跨度为 13 而非 15。
  const trapPart = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCAXIS2PLACEMENT2D(#10,$);
#18=IFCTRAPEZIUMPROFILEDEF(.AREA.,$,#11,5.,3.,2.5,0.);
#19=IFCTRAPEZIUMPROFILEDEF(.AREA.,$,#11,5.,10.,2.5,3.);
#20=IFCEXTRUDEDAREASOLID(#18,#2,#9,2.);`, 'IFC2X3', `#30=IFCCARTESIANPOINT((0.,10.,0.));
#31=IFCAXIS2PLACEMENT3D(#30,$,$);
#32=IFCEXTRUDEDAREASOLID(#19,#31,#9,2.);
#33=IFCSHAPEREPRESENTATION(#3,'Body','SweptSolid',(#32));
#34=IFCPRODUCTDEFINITIONSHAPE($,$,(#33));
#35=IFCBUILDINGELEMENTPROXY('0000000000000000000009',$,'T2',$,$,#8,#34,$,$);`));
  expect(trapPart.size[0]).toBeCloseTo(13.0, 2);
  expect(trapPart.size[1]).toBeCloseTo(2.0, 2);
  expect(trapPart.size[2]).toBeCloseTo(12.5, 2);
});

test('IfcExtrudedAreaSolidTapered（含空心截面）与 IfcRevolvedAreaSolidTapered 正确放样变截面实体', async ({page}) => {
  const extTapered = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCRECTANGLEHOLLOWPROFILEDEF(.AREA.,$,$,4.,4.,0.5,0.2,0.);
#12=IFCCARTESIANTRANSFORMATIONOPERATOR2D($,$,#10,0.5);
#13=IFCDERIVEDPROFILEDEF(.AREA.,$,#11,#12,$);
#20=IFCEXTRUDEDAREASOLIDTAPERED(#11,#2,#9,3.,#13);`));
  expect(extTapered.size[0]).toBeCloseTo(4, 2);
  expect(extTapered.size[1]).toBeCloseTo(3, 2);
  expect(extTapered.size[2]).toBeCloseTo(4, 2);
  expect(extTapered.volume).toBeGreaterThan(10);

  const revTapered = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCAXIS2PLACEMENT2D(#10,$);
#12=IFCISHAPEPROFILEDEF(.AREA.,'I',#11,0.4,0.6,0.02,0.04,0.02,$,$);
#13=IFCCARTESIANTRANSFORMATIONOPERATOR2D($,$,#10,0.5);
#14=IFCDERIVEDPROFILEDEF(.AREA.,$,#12,#13,$);
#15=IFCCARTESIANPOINT((5.,0.,0.));
#16=IFCDIRECTION((0.,1.,0.));
#17=IFCAXIS1PLACEMENT(#15,#16);
#20=IFCREVOLVEDAREASOLIDTAPERED(#12,$,#17,1.57079632679,#14);`));
  // 半径 5 绕 Y 轴旋转 90° 且末端缩至 0.5 倍：X 从 -0.2 到 5.0（跨度 5.2），Y 从 0 到 5.1（跨度 5.1），Z 跨度 0.6。
  expect(revTapered.size[0]).toBeCloseTo(5.2, 1);
  expect(revTapered.size[1]).toBeCloseTo(5.1, 1);
  expect(revTapered.size[2]).toBeCloseTo(0.6, 2);
  expect(revTapered.volume).toBeGreaterThan(0.15);
});

test('IfcSurfaceCurveSweptAreaSolid 沿二维圆弧导轨在拉伸参考面上生成弯管实体', async ({page}) => {
  const elbow = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCAXIS2PLACEMENT2D(#10,$);
#12=IFCCIRCLEPROFILEDEF(.AREA.,$,#11,0.5);
#13=IFCCIRCLE(#11,2.);
#14=IFCTRIMMEDCURVE(#13,(IFCPARAMETERVALUE(0.)),(IFCPARAMETERVALUE(1.57079632679)),.T.,.PARAMETER.);
#15=IFCARBITRARYOPENPROFILEDEF(.CURVE.,$,#14);
#16=IFCSURFACEOFLINEAREXTRUSION(#15,#2,#9,1.);
#20=IFCSURFACECURVESWEPTAREASOLID(#12,#2,#14,0.,1.57079632679,#16);`));
  // 半径 2 的 90° 圆弧扫掠半径 0.5 的圆截面：X/Z 平面跨度 2.5，高度 1.0。
  expect(elbow.size[0]).toBeCloseTo(2.5, 1);
  expect(elbow.size[1]).toBeCloseTo(1.0, 1);
  expect(elbow.size[2]).toBeCloseTo(2.5, 1);
  expect(elbow.area).toBeGreaterThan(10);
});

test('含 IfcArcIndex 的三维 IfcIndexedPolyCurve 扫掠与含反向圆弧的 Ifc2DCompositeCurve 弧墙轮廓准确还原圆弧', async ({page}) => {
  const arcSweep = await inspect(page, modelText(`#10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(1.,0.,0.),(1.2,0.2,0.),(1.,0.4,0.),(0.5,0.4,0.)),$);
#11=IFCINDEXEDPOLYCURVE(#10,(IFCLINEINDEX((1,2)),IFCARCINDEX((2,3,4)),IFCLINEINDEX((4,5))),.F.);
#20=IFCSWEPTDISKSOLID(#11,0.01,$,0.,0.5);`));
  expect(arcSweep.size[0]).toBeCloseTo(1.21, 2);
  expect(arcSweep.size[1]).toBeCloseTo(0.02, 3);
  expect(arcSweep.size[2]).toBeCloseTo(0.42, 2);

  const curvedWall = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCAXIS2PLACEMENT2D(#10,$);
#12=IFCCIRCLE(#11,2.9);
#13=IFCCIRCLE(#11,3.1);
#14=IFCCARTESIANPOINT((2.9,0.));
#15=IFCCARTESIANPOINT((0.,2.9));
#16=IFCCARTESIANPOINT((3.1,0.));
#17=IFCCARTESIANPOINT((0.,3.1));
#18=IFCTRIMMEDCURVE(#12,(#14,IFCPARAMETERVALUE(0.)),(#15,IFCPARAMETERVALUE(1.57079632679)),.T.,.CARTESIAN.);
#19=IFCTRIMMEDCURVE(#13,(#17,IFCPARAMETERVALUE(1.57079632679)),(#16,IFCPARAMETERVALUE(0.)),.F.,.CARTESIAN.);
#25=IFCPOLYLINE((#15,#17));
#26=IFCPOLYLINE((#16,#14));
#27=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#18);
#28=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#25);
#29=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#19);
#30=IFCCOMPOSITECURVESEGMENT(.CONTINUOUS.,.T.,#26);
#31=IFC2DCOMPOSITECURVE((#27,#28,#29,#30),.F.);
#32=IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,$,#31);
#20=IFCEXTRUDEDAREASOLID(#32,#2,#9,2.5);`, 'IFC2X3'));
  expect(curvedWall.size[0]).toBeCloseTo(3.1, 1);
  expect(curvedWall.size[1]).toBeCloseTo(2.5, 2);
  expect(curvedWall.size[2]).toBeCloseTo(3.1, 1);
});

test('IfcSectionedSolidHorizontal 支持非负长度、圆弧参数长度与派生任意闭合截面', async ({page}) => {
  const rail = await inspect(page, modelText(`#10=IFCCARTESIANPOINT((0.,0.));
#11=IFCDIRECTION((1.,0.));
#12=IFCAXIS2PLACEMENT2D(#10,#11);
#13=IFCVECTOR(#11,1.);
#14=IFCLINE(#10,#13);
#15=IFCCURVESEGMENT(.CONTSAMEGRADIENTSAMECURVATURE.,#12,IFCNONNEGATIVELENGTHMEASURE(0.),IFCNONNEGATIVELENGTHMEASURE(10.),#14);
#16=IFCCARTESIANPOINT((10.,0.));
#17=IFCAXIS2PLACEMENT2D(#16,#11);
#18=IFCCIRCLE(#12,20.);
#19=IFCCURVESEGMENT(.DISCONTINUOUS.,#17,IFCNONNEGATIVELENGTHMEASURE(0.),IFCPARAMETERVALUE(0.5),#18);
#25=IFCCOMPOSITECURVE((#15,#19),.U.);
#26=IFCCURVESEGMENT(.DISCONTINUOUS.,#12,IFCNONNEGATIVELENGTHMEASURE(0.),IFCPARAMETERVALUE(20.),#14);
#27=IFCGRADIENTCURVE((#26),.U.,#25,$);
#28=IFCCARTESIANPOINTLIST2D(((-1.,0.),(-2.,-1.),(2.,-1.),(1.,0.)),$);
#29=IFCINDEXEDPOLYCURVE(#28,(IFCLINEINDEX((1,2)),IFCLINEINDEX((2,3)),IFCLINEINDEX((3,4)),IFCLINEINDEX((4,1))),$);
#30=IFCARBITRARYCLOSEDPROFILEDEF(.AREA.,'P1',#29);
#31=IFCDIRECTION((0.,1.));
#32=IFCCARTESIANTRANSFORMATIONOPERATOR2D(#11,#31,#10,$);
#33=IFCDERIVEDPROFILEDEF(.AREA.,$,#30,#32,$);
#34=IFCPOINTBYDISTANCEEXPRESSION(IFCNONNEGATIVELENGTHMEASURE(2.),$,$,$,#27);
#35=IFCPOINTBYDISTANCEEXPRESSION(IFCNONNEGATIVELENGTHMEASURE(18.),$,$,$,#27);
#36=IFCAXIS2PLACEMENTLINEAR(#34,$,$);
#37=IFCAXIS2PLACEMENTLINEAR(#35,$,$);
#20=IFCSECTIONEDSOLIDHORIZONTAL(#27,(#33,#33),(#36,#37),.T.);`, 'IFC4X3_ADD2'));
  expect(rail.size[0]).toBeGreaterThan(15);
  expect(rail.size[1]).toBeCloseTo(1.0, 2);
  expect(rail.volume).toBeGreaterThan(40);
});

test('IFC 文件包含残缺属性关系时仍安全导入实体几何而不抛错', async ({page}) => {
  const brokenRel = modelText(`#19=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,2.,2.);
#20=IFCEXTRUDEDAREASOLID(#19,#2,#9,3.);`, 'IFC4',
    `#90=IFCRELDEFINESBYPROPERTIES('0000000000000000000099',$,'Broken',$,(#23),$);`);
  const part = await inspect(page, brokenRel);
  expect(part.size).toEqual([2, 3, 2]);
});
