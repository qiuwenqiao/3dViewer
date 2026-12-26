//////////////////////////////////////////////////////////////////////////
//Desc:  用 STEP 实体引用和 OCCT 返回的网格分组复现嵌套装配、同名件与内腔的材质丢失。
import test from 'node:test';
import assert from 'node:assert/strict';
import {RestoreStepStyles} from '../../source/engine/import/stepstyles.js';

// 同名子件按装配使用关系排列，第二个子件的内腔有一个单独指定颜色的面。
const source = new TextEncoder().encode(`
#1=PRODUCT('A','A','',());
#2=PRODUCT_DEFINITION_FORMATION('','',#1);
#3=PRODUCT_DEFINITION('','',#2,#99);
#4=PRODUCT_DEFINITION_SHAPE('','',#3);
#5=SHAPE_DEFINITION_REPRESENTATION(#4,#6);
#6=SHAPE_REPRESENTATION('',(),#99);
#7=NEXT_ASSEMBLY_USAGE_OCCURRENCE('1','','',#3,#13,$);
#8=NEXT_ASSEMBLY_USAGE_OCCURRENCE('2','','',#3,#23,$);
#11=PRODUCT('X','Part 1','',());
#12=PRODUCT_DEFINITION_FORMATION('','',#11);
#13=PRODUCT_DEFINITION('','',#12,#99);
#14=PRODUCT_DEFINITION_SHAPE('','',#13);
#15=SHAPE_DEFINITION_REPRESENTATION(#14,#16);
#16=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#17),#99);
#17=MANIFOLD_SOLID_BREP('',#18);
#18=CLOSED_SHELL('',(#100,#101,#102,#103));
#21=PRODUCT('Y','Part 1','',());
#22=PRODUCT_DEFINITION_FORMATION('','',#21);
#23=PRODUCT_DEFINITION('','',#22,#99);
#24=PRODUCT_DEFINITION_SHAPE('','',#23);
#25=SHAPE_DEFINITION_REPRESENTATION(#24,#26);
#26=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#27),#99);
#27=BREP_WITH_VOIDS('',#28,(#29));
#28=CLOSED_SHELL('',(#104,#105,#106,#107));
#29=ORIENTED_CLOSED_SHELL('',*,#30,.F.);
#30=CLOSED_SHELL('',(#108,#109,#110,#111));
#31=STYLED_ITEM('',(#34),#100);
#32=STYLED_ITEM('',(#34),#109);
#34=PRESENTATION_STYLE_ASSIGNMENT((#35));
#35=SURFACE_STYLE_USAGE(.BOTH.,#36);
#36=SURFACE_SIDE_STYLE('',(#37));
#37=SURFACE_STYLE_FILL_AREA(#38);
#38=FILL_AREA_STYLE('',(#39));
#39=FILL_AREA_STYLE_COLOUR('',#40);
#40=COLOUR_RGB('red',1.,0.,0.);
`);

test('同名子件合并到父节点后仍按装配引用和内外壳面序恢复面颜色', async () => {
  const meshes = [4, 8].map(length => ({
    name: 'Part 1',
    brep_faces: Array.from({length}, () => ({color: null})),
  }));
  await RestoreStepStyles(source, {root: {name: 'A', meshes: [0, 1], children: []}, meshes},
    async () => ({success: true, root: {name: '', children: [], meshes: []}}));
  assert.deepEqual(meshes[0].brep_faces[0].color, [1, 0, 0]);
  assert.deepEqual(meshes[1].brep_faces[5].color, [1, 0, 0]);
  assert.equal(meshes[1].brep_faces[0].color, null);
});

test('混合装配先展开下级零件再匹配自身实体，匿名网格也保留面色与底色', async () => {
  const nested = new TextDecoder().decode(source)
    .replace("#3,#23", "#13,#23")
    .replace("#31=STYLED_ITEM('',(#34),#100)", "#31=STYLED_ITEM('',(#34),#17)");
  const meshes = [8, 4].map(length => ({
    name: '',
    brep_faces: Array.from({length}, () => ({color: null})),
  }));
  await RestoreStepStyles(new TextEncoder().encode(nested),
    {root: {name: 'A', meshes: [0, 1], children: []}, meshes},
    async () => ({success: true, root: {name: '', children: [], meshes: []}}));
  assert.deepEqual(meshes[0].brep_faces[5].color, [1, 0, 0]);
  assert.deepEqual(meshes[1].color, [1, 0, 0]);
});

test('辅助曲面关系不覆盖同一产品的实体关系和装配面色', async () => {
  const data = new TextDecoder().decode(source).replace('#14,#16', '#14,#50') + `
#50=SHAPE_REPRESENTATION('',(),#99);
#51=SHAPE_REPRESENTATION_RELATIONSHIP('','',#50,#16);
#52=SHAPE_REPRESENTATION_RELATIONSHIP('','',#50,#53);
#53=GEOMETRICALLY_BOUNDED_SURFACE_SHAPE_REPRESENTATION('',(),#99);`;
  const meshes = [4, 8].map(length => ({
    name: '', brep_faces: Array.from({length}, () => ({color: null})),
  }));
  await RestoreStepStyles(new TextEncoder().encode(data),
    {root: {name: 'A', meshes: [0, 1], children: []}, meshes},
    async () => ({success: true, root: {name: '', children: [], meshes: []}}));
  assert.deepEqual(meshes[0].brep_faces[0].color, [1, 0, 0]);
});

test('合并装配中单个壳被拆面不影响同组可匹配零件的颜色', async () => {
  const styled = new TextEncoder().encode(new TextDecoder().decode(source) + "#41=STYLED_ITEM('',(#34),#27);");
  const meshes = [4, 9].map(length => ({
    name: '', brep_faces: Array.from({length}, () => ({color: null})),
  }));
  await RestoreStepStyles(styled, {root: {name: 'A', meshes: [0, 1], children: []}, meshes},
    async () => ({success: true, root: {name: '', children: [], meshes: []}}));
  assert.deepEqual(meshes[0].brep_faces[0].color, [1, 0, 0]);
  assert.deepEqual(meshes[1].color, [1, 0, 0]);
  assert.ok(meshes[1].brep_faces.every(face => face.color === null));
});

test('附文档产品名称为空时按产品标识匹配覆盖面', async () => {
  const data = new TextDecoder().decode(source)
    .replace("PRODUCT('X','Part 1'", "PRODUCT('X',''")
    .replace("#13=PRODUCT_DEFINITION('','',#12,#99)", "#13=PRODUCT_DEFINITION_WITH_ASSOCIATED_DOCUMENTS('','',#12,#99,(#50))")
    .replace("#31=STYLED_ITEM('',(#34),#100)", "#31=OVER_RIDING_STYLED_ITEM('',(#34),#100,#90)");
  const meshes = [{name: 'X', brep_faces: Array.from({length: 4}, () => ({color: null}))}];
  await RestoreStepStyles(new TextEncoder().encode(data), {root: {name: 'X', meshes: [0], children: []}, meshes},
    async () => ({success: false}));
  assert.deepEqual(meshes[0].brep_faces.map(face => face.color), [[1, 0, 0], null, null, null]);
});
