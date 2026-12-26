//////////////////////////////////////////////////////////////////////////
//Desc:  用浏览器实际加载随站点发布的 IFC 内核，验证实体、截面、扫掠及属性。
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
//Result: 模型各轴跨度、表面积、三角面数及构件属性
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
    return {size, area: engine.CalculateSurfaceArea(model), color: [r, g, b], properties};
  }, source);
}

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
