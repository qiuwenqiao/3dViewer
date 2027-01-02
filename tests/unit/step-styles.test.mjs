//////////////////////////////////////////////////////////////////////////
//Desc:  用 STEP 实体引用和 OCCT 返回的网格分组复现嵌套装配、同名件与内腔的材质丢失。
import test from 'node:test';
import assert from 'node:assert/strict';
import {assembly, tetrahedron} from '../fixtures/step-samples.mjs';
import {PrepareStepGeometry} from '../../source/engine/import/stepgeometry.js';
import {StepRecords} from '../../source/engine/import/stepinput.js';
import {IndexStepStyle, RestoreStepStyles} from '../../source/engine/import/stepstyles.js';

test('无需几何修正的单文件 STEP 只顺序读取一次原件，内核可从记录重复定位', () => {
  const input = new TextEncoder().encode(tetrahedron);
  let next = 0;
  const {file} = PrepareStepGeometry({
    byteLength: input.length,
    readAt(at, length) {
      assert.equal(at, next);
      next += length;
      return input.slice(at, next).buffer;
    },
    readInto() { assert.fail('内核回读了 STEP 原件'); }
  });
  assert.equal(next, input.length);
  const bytes = new Uint8Array(file.byteLength);
  const split = Math.floor(bytes.length / 2);
  file.readInto(split, bytes.length - split, split, bytes);
  file.readInto(0, split, 0, bytes);
  assert.equal(new TextDecoder().decode(bytes).trimEnd(), tetrahedron.trimEnd());
});

test('STEP 预览轮廓按装配位姿绘制，同一零件沿 X 方向平移后保留两份', () => {
  const input = new TextEncoder().encode(assembly.replace('ENDSEC;\nEND-ISO', `
#100=CARTESIAN_POINT('',(40.,0.,0.));
#101=AXIS2_PLACEMENT_3D('',#100,#58,#62);
#102=ITEM_DEFINED_TRANSFORMATION('','',#54,#101);
#103=(REPRESENTATION_RELATIONSHIP('','',#9,#75)REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(#102)SHAPE_REPRESENTATION_RELATIONSHIP());
ENDSEC;
END-ISO`));
  let lines, topology;
  const {styles} = PrepareStepGeometry({
    byteLength: input.length,
    readAt: (at, n) => input.slice(at, at + n).buffer
  }, null, null, (data, _, preview) => { lines = data; topology = preview; });
  const x = lines.filter((_, i) => i % 3 === 0);
  assert.deepEqual([...new Set(x)].sort((a, b) => a - b), [10, 20, 40, 50]);
  for (const medium of [false, true]) {
    const {triangles, colors} = topology.Build(styles, topology.Budget(medium));
    assert.equal(triangles.length / 9, 8);
    assert.deepEqual([...new Set(triangles.filter((_, i) => i % 3 === 0))].sort((a, b) => a - b), [10, 20, 40, 50]);
    const palette = new Set();
    for (let i = 0; i < colors.length; i += 3) palette.add(colors.slice(i, i + 3).join(','));
    assert.deepEqual(palette, new Set(['255,153,0', '5,204,255']));
  }
});

test('不同方向的圆柱边界连接成侧壁，中等精度加密后也不能跨过圆心封顶', () => {
  const bytes = new TextEncoder().encode(`
#1=SHAPE_REPRESENTATION('',(#2),#99);
#2=ADVANCED_FACE('',(#3,#4),#5,.T.);
#3=FACE_BOUND('',#6,.T.);
#4=FACE_BOUND('',#7,.T.);
#5=CYLINDRICAL_SURFACE('',#8,4.);
#6=EDGE_LOOP('',(#10));
#7=EDGE_LOOP('',(#11,#12));
#8=AXIS2_PLACEMENT_3D('',#20,$,$);
#9=AXIS2_PLACEMENT_3D('',#21,$,$);
#10=ORIENTED_EDGE('',*,*,#13,.T.);
#11=ORIENTED_EDGE('',*,*,#14,.F.);
#12=ORIENTED_EDGE('',*,*,#15,.F.);
#13=EDGE_CURVE('',#16,#16,#18,.T.);
#14=EDGE_CURVE('',#17,#24,#19,.T.);
#15=EDGE_CURVE('',#24,#17,#19,.T.);
#16=VERTEX_POINT('',#22);
#17=VERTEX_POINT('',#23);
#18=CIRCLE('',#8,4.);
#19=CIRCLE('',#9,4.);
#20=CARTESIAN_POINT('',(0.,0.,0.));
#21=CARTESIAN_POINT('',(0.,0.,3.));
#22=CARTESIAN_POINT('',(4.,0.,0.));
#23=CARTESIAN_POINT('',(4.,0.,3.));
#24=VERTEX_POINT('',#25);
#25=CARTESIAN_POINT('',(-4.,0.,3.));
`);
  let topology;
  const {styles} = PrepareStepGeometry({byteLength: bytes.length, readAt: (p,n) => bytes.slice(p,p+n).buffer},
    null, null, (_, pairs, preview) => { topology = preview; });
  const levels = [false, true].map(medium => topology.Build(styles, topology.Budget(medium)).triangles);
  assert.ok(levels[1].length > levels[0].length && levels[0].length > 0);
  for (const points of levels) {
    for (let i = 0; i < points.length; i += 9) {
      assert.equal(new Set([points[i+2], points[i+5], points[i+8]]).size, 2);
      const x = points[i] + points[i+3] + points[i+6], y = points[i+1] + points[i+4] + points[i+7];
      assert.ok(Math.hypot(x, y) / 3 > 3.9);
    }
  }
});

// 两端落在直径上的边必须沿圆弧走，不能直接穿过圆心。
function previewEdge(curve, sense = '.T.', end = '#5') {
  const text = new TextEncoder().encode(`
#1=SHAPE_REPRESENTATION('',(#2),#99);
#2=EDGE_CURVE('',#4,${end},#3,${sense});
#3=${curve};
#4=VERTEX_POINT('',#6);
#5=VERTEX_POINT('',#7);
#6=CARTESIAN_POINT('',(4.,0.,0.));
#7=CARTESIAN_POINT('',(-4.,0.,0.));
#8=AXIS2_PLACEMENT_3D('',#9,$,$);
#9=CARTESIAN_POINT('',(0.,0.,0.));
#10=CARTESIAN_POINT('',(0.,8.,0.));
#11=SURFACE_CURVE('',#12,(),.CURVE_3D.);
#12=CIRCLE('',#8,4.);
`);
  let lines;
  PrepareStepGeometry({byteLength: text.length, readAt: (p,n) => text.slice(p,p+n).buffer},
    null, null, data => { lines = data; });
  assert.ok(lines?.length > 6);
  return Array.from(lines.filter((_, i) => i % 3 === 1));
}

test('STEP 半圆与反向圆弧按边的同向标记选择半边', () => {
  const top = previewEdge("SURFACE_CURVE('',#12,(),.CURVE_3D.)");
  const bottom = previewEdge("CIRCLE('',#8,4.)", '.F.');
  assert.equal(Math.max(...top), 4);
  assert.equal(Math.min(...bottom), -4);
  assert.ok(top.every(y => y >= -1e-6) && bottom.every(y => y <= 1e-6));
});

test('STEP 闭合椭圆和弯曲的样条轮廓保留离开端点连线的部分', () => {
  const ellipse = previewEdge("ELLIPSE('',#8,4.,2.)", '.T.', '#4');
  assert.equal(Math.max(...ellipse), 2);
  assert.equal(Math.min(...ellipse), -2);
  const spline = previewEdge("B_SPLINE_CURVE_WITH_KNOTS('',2,(#6,#10,#7),.UNSPECIFIED.,.F.,.F.,(3,3),(0.,1.),.UNSPECIFIED.)");
  assert.equal(Math.max(...spline), 4);
});

test('裁剪样条仅取拓扑端点之间的一段', () => {
  const y = previewEdge("B_SPLINE_CURVE_WITH_KNOTS('',1,(#6,#10,#7,#13),.UNSPECIFIED.,.F.,.F.,(2,1,1,2),(0.,1.,2.,3.),.UNSPECIFIED.);\n#13=CARTESIAN_POINT('',(0.,80.,0.))");
  assert.equal(Math.max(...y), 8);
});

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

//////////////////////////////////////////////////////////////////////////
//Desc:  让最小 STEP 片段经过与内核相同的扫描和样式索引。
//Params: [IN] bytes STEP 实体片段，[IN/OUT] result 需要恢复面色的模型
function restore(bytes, result) {
  const styles = new Map();
  const file = {byteLength: bytes.length, readAt: (offset, size) => bytes.slice(offset, offset + size).buffer};
  for (const entry of StepRecords(file)) IndexStepStyle(styles, entry);
  RestoreStepStyles(styles, result);
}

test('同名子件合并到父节点后仍按装配引用和内外壳面序恢复面颜色', async () => {
  const meshes = [4, 8].map(length => ({
    name: 'Part 1',
    brep_faces: Array.from({length}, () => ({color: null})),
  }));
  restore(source, {root: {name: 'A', meshes: [0, 1], children: []}, meshes});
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
  restore(new TextEncoder().encode(nested),
    {root: {name: 'A', meshes: [0, 1], children: []}, meshes});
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
  restore(new TextEncoder().encode(data),
    {root: {name: 'A', meshes: [0, 1], children: []}, meshes});
  assert.deepEqual(meshes[0].brep_faces[0].color, [1, 0, 0]);
});

test('合并装配中单个壳被拆面不影响同组可匹配零件的颜色', async () => {
  const styled = new TextEncoder().encode(new TextDecoder().decode(source) + "#41=STYLED_ITEM('',(#34),#27);");
  const meshes = [4, 9].map(length => ({
    name: '', brep_faces: Array.from({length}, () => ({color: null})),
  }));
  restore(styled, {root: {name: 'A', meshes: [0, 1], children: []}, meshes});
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
  restore(new TextEncoder().encode(data), {root: {name: 'X', meshes: [0], children: []}, meshes});
  assert.deepEqual(meshes[0].brep_faces.map(face => face.color), [[1, 0, 0], null, null, null]);
});

test('STEP 分块保留非 UTF-8 名称、跨块注释及引号内分号的原字节', () => {
    const input = Buffer.from(" ".repeat(31) + "/* ; */ #15=PRODUCT('a;''b','\x80\x99\xe9',$,());", 'latin1');
    const source = {
        byteLength: input.length,
        readAt: (at, n) => Uint8Array.from(input.subarray(at, at + n)).buffer,
    };
    assert.deepEqual([...StepRecords(source)], [
        {id: '#15', value: "PRODUCT('a;''b','\x80\x99\xe9',$,())"}
    ]);
});
