//////////////////////////////////////////////////////////////////////////
//Desc:  用最小 ASCII FBX 验证场景连接、空间变换、蒙皮与材质导入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {Group, AnimationClip, VectorKeyframeTrack, LoadingManager} from 'three';
import {ImporterThreeFbx} from '../../source/engine/import/importerthree.js';
import {Model} from '../../source/engine/model/model.js';

//////////////////////////////////////////////////////////////////////////
//Desc:  拼装一个带附加节点的三角网格，经过查看器实际加载器和模型转换。
//Params: [IN] options 可选的 FBX 对象、连接、全局属性、模型属性和几何图层
//        [IN] rewrite 对测试文本施加的格式变化
//Result: 转换后的查看器模型
function readFbx({objects = '', links = '', settings = '', layers = '', parent = 0, modelProperties = ''} = {}, rewrite = text => text) {
  const source = `; FBX 7.4.0 project file
FBXHeaderExtension: {
	FBXVersion: 7400
}
GlobalSettings: {
	Properties70: {
${settings}
	}
}
Objects: {
	Geometry: 1, "Geometry::face", "Mesh" {
		Vertices: *9 {
			a: 1,2,3,2,2,3,1,3,3
		}
		PolygonVertexIndex: *3 {
			a: 0,1,-3
		}
${layers}
	}
	Model: 2, "Model::part", "Mesh" {
		Version: 232
${modelProperties}
	}
${objects}
}
Connections: {
	C: "OO",1,2
	C: "OO",2,${parent}
${links}
}`;
  const importer = new ImporterThreeFbx();
  importer.model = new Model();
  importer.ResetContent();
  const scene = importer.CreateLoader(new LoadingManager()).parse(new TextEncoder().encode(rewrite(source)).buffer, '');
  importer.OnThreeObjectsLoaded(scene, () => {});
  return importer.GetModel();
}

//////////////////////////////////////////////////////////////////////////
//Desc:  取首个顶点的世界坐标，消除正交旋转的浮点尾差。
//Params: [IN] model 已转换的模型
//Result: 世界坐标分量
function firstPosition(model) {
  const vertices = [];
  model.EnumerateVertices(p => vertices.push([p.x, p.y, p.z].map(x => Math.round(x * 1e6) / 1e6)));
  return vertices[0];
}

test('未连接的渲染设置节点不影响网格导入', () => {
  const model = readFbx({objects: `	Model: 3, "Model::RenderSettings", "Null" {
		Version: 232
	}`});
  assert.equal(model.TriangleCount(), 1);
});

test('没有关联几何的 Skin 不参与场景绑定', () => {
  const model = readFbx({objects: `	Deformer: 3, "Deformer::unused", "Skin" {
		Version: 101
	}
	Deformer: 4, "SubDeformer::cluster", "Cluster" {
		TransformLink: *16 {
			a: 1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1
		}
	}`, links: '	C: "OO",4,3'});
  assert.equal(model.TriangleCount(), 1);
});

const skin = `	Deformer: 3, "Deformer::skin", "Skin" {
		Version: 101
	}
	Deformer: 4, "SubDeformer::cluster", "Cluster" {
		Indexes: *3 {
			a: 0,1,2
		}
		Weights: *3 {
			a: 1,1,1
		}
		Transform: *16 {
			a: 1,0,0,0,0,1,0,0,0,0,1,0,0,-1,0,1
		}
		TransformLink: *16 {
			a: 1,0,0,0,0,1,0,0,0,0,1,0,0,1,0,1
		}
	}`;
const skinLinks = `	C: "OO",3,1
	C: "OO",4,3`;

test('作为簇关节的网格仍保留自身几何并能绑定', () => {
  const model = readFbx({objects: skin, links: skinLinks + '\n	C: "OO",2,4'});
  assert.equal(model.TriangleCount(), 1);
  assert.deepEqual(firstPosition(model), [1, 1, 3]);
});

test('无 Pose 时按簇偏移和关节变换更新顶点与法线', () => {
  const model = readFbx({
    objects: skin + `
	Model: 5, "Model::joint", "LimbNode" {
		Properties70: {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,5,0
			P: "Lcl Rotation", "Lcl Rotation", "", "A",90,0,0
		}
	}`,
    links: skinLinks + '\n	C: "OO",5,4\n	C: "OO",5,0',
    layers: `		LayerElementNormal: 0 {
			MappingInformationType: "ByVertice"
			ReferenceInformationType: "Direct"
			Normals: *9 {
				a: 0,0,1,0,0,1,0,0,1
			}
		}`
  });
  assert.deepEqual(firstPosition(model), [1, 2, 1]);
  assert.ok(model.GetMesh(0).GetNormal(0).y < -0.999);
});

test('按全局轴序和符号统一到 Y-up，保留单位根变换', () => {
  const model = readFbx({settings: `		P: "CoordAxis", "int", "", "",2
		P: "CoordAxisSign", "int", "", "",-1
		P: "UpAxis", "int", "", "",0
		P: "UpAxisSign", "int", "", "",1
		P: "FrontAxis", "int", "", "",1
		P: "FrontAxisSign", "int", "", "",-1`});
  assert.deepEqual(firstPosition(model), [-3, 1, -2]);
  assert.ok(model.GetRootNode().GetTransformation().IsIdentity());
});

test('单组上的旋转和几何偏移作用于子件，根节点不携带文件旋转', () => {
  const model = readFbx({parent: 3, objects: `	Model: 3, "Model::assembly", "Null" {
		Properties70: {
			P: "PreRotation", "Vector3D", "Vector", "",-90,0,0
			P: "GeometricTranslation", "Vector3D", "Vector", "",4,0,0
		}
	}`, links: '	C: "OO",3,0'});
  assert.ok(model.GetRootNode().GetTransformation().IsIdentity());
  assert.deepEqual(firstPosition(model), [5, 3, -2]);
});

const material = `	Material: 3, "Material::paint", "" {
		ShadingModel: "phong"
		Properties70: {
			P: "TransparentColor", "Color", "", "A",1,1,1
			P: "DiffuseColor", "Color", "", "A",0.6,0.2,0
			P: "EmissiveColor", "Color", "", "A",0,1,0
			P: "AmbientColor", "Color", "", "A",1,0,0
		}
	}`;
const paintLink = '	C: "OO",3,2';

test('单独的透明色不启用透明，显式半透明和全透明仍然有效', () => {
  for (const [property, opacity] of [['', 1], ['Opacity", "double", "", "",0', 0], ['TransparencyFactor", "double", "", "",0.6', 0.4]]) {
    const objects = property ? material.replace('		}', '			P: "' + property + '\n		}') : material;
    const paint = readFbx({objects, links: paintLink}).GetMaterial(0);
    assert.equal(paint.opacity, opacity);
    assert.equal(paint.transparent, opacity < 1);
  }
});

test('保留自发光颜色及环境色', () => {
  const paint = readFbx({objects: material, links: paintLink}).GetMaterial(0);
  assert.equal(paint.emissive.g, 255);
  assert.equal(paint.ambient.r, 255);
});

test('显式材质不被遮罩覆盖，无材质时保留顶点颜色', () => {
  const layers = `		LayerElementColor: 0 {
			MappingInformationType: "ByVertice"
			ReferenceInformationType: "Direct"
			Colors: *12 {
				a: 0,0,0,0,0,0,0,0,0,0,0,0
			}
		}`;
  const model = readFbx({objects: material, links: paintLink, layers});
  assert.equal(model.VertexColorCount(), 0);
  assert.equal(model.GetMaterial(model.GetMesh(0).GetTriangle(0).mat).color.r, 153);
  assert.equal(readFbx({layers}).VertexColorCount(), 3);
});

test('ByControlPoint 按控制点读取带索引的 UV 和直接法线', () => {
  const model = readFbx({layers: `		LayerElementUV: 0 {
			MappingInformationType: "ByControlPoint"
			ReferenceInformationType: "IndexToDirect"
			UV: *6 {
				a: 0,1,1,0,0.25,0.5
			}
			UVIndex: *3 {
				a: 2,1,0
			}
		}
		LayerElementNormal: 0 {
			MappingInformationType: "ByControlPoint"
			ReferenceInformationType: "Direct"
			Normals: *9 {
				a: 0,0,1,0,0,1,0,0,1
			}
		}`});
  assert.equal(model.GetMesh(0).GetTextureUV(0).x, 0.25);
  assert.equal(model.GetMesh(0).GetNormal(0).z, 1);
});

test('Line 的负索引结束当前折线且相邻折线不误连', () => {
  const model = readFbx({objects: `	Geometry: 3, "Geometry::ring", "Line" {
		Points: *12 {
			a: 0,0,0,1,0,0,1,1,0,0,1,0
		}
		PointsIndex: *4 {
			a: 0,-2,2,-4
		}
	}
	Model: 4, "Model::wire", "Line" {
		Version: 232
	}`, links: '	C: "OO",3,4\n	C: "OO",4,0'});
  assert.equal(model.LineSegmentCount(), 2);
});

test('相对形变按初始百分比叠加一次', () => {
  const model = readFbx({objects: `	Deformer: 3, "Deformer::shape", "BlendShape" {
		Version: 100
	}
	Deformer: 4, "SubDeformer::bulge", "BlendShapeChannel" {
		DeformPercent: 50
		FullWeights: *1 {
			a: 100
		}
	}
	Geometry: 5, "Geometry::bulge", "Shape" {
		Indexes: *1 {
			a: 0
		}
		Vertices: *3 {
			a: 0,2,0
		}
	}`, links: '	C: "OO",3,1\n	C: "OO",4,3\n	C: "OO",5,4'});
  assert.deepEqual(firstPosition(model), [1, 3, 3]);
  assert.equal(model.GetMesh(0).GetVertex(1).y, 2);
});

test('多级形变在相邻目标间插值，按控制点映射法线', () => {
  const model = readFbx({
    layers: `		LayerElementNormal: 0 {
			MappingInformationType: "ByControlPoint"
			ReferenceInformationType: "Direct"
			Normals: *9 {
				a: 0,0,1,0,0,1,0,0,1
			}
		}`,
    objects: `	Deformer: 3, "Deformer::shape", "BlendShape" {
		Version: 100
	}
	Deformer: 4, "SubDeformer::bulge", "BlendShapeChannel" {
		DeformPercent: 75
		FullWeights: *2 {
			a: 50,100
		}
	}
	Geometry: 5, "Geometry::half", "Shape" {
		Indexes: *1 {
			a: 0
		}
		Vertices: *3 {
			a: 0,0,1
		}
		Normals: *3 {
			a: 0,0,1
		}
	}
	Geometry: 6, "Geometry::full", "Shape" {
		Indexes: *1 {
			a: 0
		}
		Vertices: *3 {
			a: 0,0,3
		}
		Normals: *3 {
			a: 0,1,0
		}
	}`, links: '	C: "OO",3,1\n	C: "OO",4,3\n	C: "OO",5,4\n	C: "OO",6,4'
  });
  assert.deepEqual(firstPosition(model), [1, 2, 5]);
  assert.ok(Math.abs(model.GetMesh(0).GetNormal(0).y - Math.SQRT1_2) < 1e-6);
  assert.equal(model.GetMesh(0).GetNormal(1).z, 1);
});

test('遮罩颜色不会让多材质网格丢失指定的第二个材质槽', () => {
  const model = readFbx({
    objects: material + '\n' + material.replace('Material: 3', 'Material: 4').replace('::paint', '::second'),
    links: paintLink + '\n	C: "OO",4,2',
    layers: `		LayerElementColor: 0 {
			MappingInformationType: "ByVertice"
			ReferenceInformationType: "Direct"
			Colors: *12 {
				a: 0,0,0,1,0,0,0,1,0,0,0,1
			}
		}
		LayerElementMaterial: 0 {
			MappingInformationType: "ByPolygon"
			ReferenceInformationType: "IndexToDirect"
			Materials: *1 {
				a: 1
			}
		}`
  });
  const triangle = model.GetMesh(0).GetTriangle(0);
  assert.equal(model.GetMaterial(triangle.mat)?.name, 'second');
  assert.equal(triangle.HasVertexColors(), false);
});

test('逐控制点图层声明索引但仅提供一一对应的数据时仍能读出颜色、法线和 UV', () => {
  const layers = `		LayerElementColor: 0 {
			MappingInformationType: "ByVertice"
			ReferenceInformationType: "IndexToDirect"
			Colors: *12 {
				a: 1,0,0,1,0,1,0,1,0,0,1,1
			}
		}`;
  assert.equal(readFbx({layers}).GetMesh(0).GetVertexColor(1).g, 255);
  const mesh = readFbx({layers: layers + `
		LayerElementNormal: 0 {
			MappingInformationType: "ByControlPoint"
			ReferenceInformationType: "IndexToDirect"
			Normals: *9 {
				a: 0,0,1,0,0,1,0,0,1
			}
		}
		LayerElementUV: 0 {
			MappingInformationType: "ByVertice"
			ReferenceInformationType: "IndexToDirect"
			UV: *6 {
				a: 0,0,1,0,0,1
			}
		}`}).GetMesh(0);
  assert.equal(mesh.GetNormal(0).z, 1);
  assert.equal(mesh.GetTextureUV(2).y, 1);
  assert.throws(() => readFbx({layers: layers.replace('1,0,0,1,0,1,0,1,', '')}), /ColorIndex/);
});

test('灯光颜色的 XYZ 曲线不干扰网格加载', () => {
  const model = readFbx({objects: `	AnimationCurveNode: 3, "AnimCurveNode::Color", "" {
		Version: 100
	}
	AnimationCurve: 4, "AnimCurve::", "" {
		KeyTime: *1 {
			a: 0
		}
		KeyValueFloat: *1 {
			a: 1
		}
	}`, links: '	C: "OP",4,3,"d|Z"'});
  assert.equal(model.TriangleCount(), 1);
});

test('Phong 高光系数只乘入原始镜面色，旧版合成色不重复计算', () => {
  for (const combined of [false, true]) {
    const objects = material.replace('		}', `			P: "SpecularColor", "Color", "", "A",0.8,0.4,0
			P: "SpecularFactor", "Number", "", "A",0.25
			P: "Shininess", "Number", "", "A",25
${combined ? '			P: "Specular", "ColorRGB", "", "",0.2,0.1,0' : ''}
		}`);
    const paint = readFbx({objects, links: paintLink}).GetMaterial(0);
    assert.equal(paint.specular.r, 51);
    assert.equal(paint.shininess, 0.25);
  }
});

test('所有面角共享一项 UV 时只查一次索引', () => {
  const mesh = readFbx({layers: `		LayerElementUV: 0 {
			MappingInformationType: "AllSame"
			ReferenceInformationType: "IndexToDirect"
			UV: *4 {
				a: 0,0,0.75,1
			}
			UVIndex: *1 {
				a: 1
			}
		}`}).GetMesh(0);
  assert.equal(mesh.GetTextureUV(2).x, 0.75);
});

test('Z-up 蒙皮按几何偏移、簇变换和关节姿态计算包围盒，节点位移不重复叠加', () => {
  const model = readFbx({
    settings: `		P: "CoordAxis", "int", "", "",0
		P: "UpAxis", "int", "", "",2
		P: "FrontAxis", "int", "", "",1
		P: "FrontAxisSign", "int", "", "",-1`,
    modelProperties: `		Properties70: {
			P: "Lcl Translation", "Lcl Translation", "", "A",10,0,0
			P: "GeometricTranslation", "Vector3D", "", "",4,0,0
			P: "GeometricRotation", "Vector3D", "", "",0,0,90
		}`,
    objects: skin.replace('0,-1,0,1', '10,-1,0,1') + `
	Model: 5, "Model::joint", "LimbNode" {
		Properties70: {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,5,0
			P: "Lcl Rotation", "Lcl Rotation", "", "A",90,0,0
		}
	}`,
    links: skinLinks + '\n	C: "OO",5,4\n	C: "OO",5,0'
  });
  const vertices = [];
  model.EnumerateVertices(p => vertices.push(p));
  for (const [axis, min, max] of [['x', 11, 12], ['y', 0, 1], ['z', -2, -2]]) {
    const values = vertices.map(p => p[axis]);
    assert.ok(Math.abs(Math.min(...values) - min) < 1e-6);
    assert.ok(Math.abs(Math.max(...values) - max) < 1e-6);
  }
});

test('MotionBuilder 属性字符串中的花括号不改变连接表层级', () => {
  const model = readFbx({modelProperties: `		Properties70: {
			P: "MoBuAttrBlindData", "KString", "", "", "TimeMarks: {&lf; }"
		}`});
  assert.equal(model.TriangleCount(), 1);
});

test('未启用旋转空间的节点忽略模板禁用的前置旋转，保留局部旋转', () => {
  const model = readFbx({modelProperties: `		Properties70: {
			P: "PreRotation", "Vector3D", "", "",90,0,0
			P: "Lcl Rotation", "Lcl Rotation", "", "A",0,0,90
		}`}, text => text.replace('Objects: {', `Definitions: {
	ObjectType: "Model" {
		PropertyTemplate: "FbxNode" {
			Properties70: {
				P: "RotationActive", "bool", "", "",0
			}
		}
	}
}
Objects: {`));
  assert.deepEqual(firstPosition(model), [-2, 1, 3]);
});

test('空间四边形投影交叉时仍保留两个三角形与尖端', () => {
  const model = readFbx({}, text => text.replace('*9', '*12').replace('1,2,3,2,2,3,1,3,3',
    '-0.5,-2.45,-0.5,-0.5,1.52,0.5,0.5,0,-0.5,0.5,-3.16,0.5').replace('*3', '*4').replace('0,1,-3', '0,1,3,-3'));
  assert.equal(model.TriangleCount(), 2);
  const ys = [];
  model.EnumerateVertices(p => ys.push(p.y));
  assert.ok(Math.min(...ys) < -3.15 && Math.max(...ys) > 1.51);
});

test('骨骼动作晚于零时刻开始时预览保留保存的关节位置', () => {
  const scene = new Group(), joint = new Group();
  joint.name = 'joint';
  joint.isSkinnedMesh = true;
  scene.add(joint);
  scene.animations = [new AnimationClip('pose', 2, [new VectorKeyframeTrack('joint.position', [1, 2], [5, 0, 0, 6, 0, 0])])];
  new ImporterThreeFbx().GetMainObject(scene);
  assert.equal(joint.position.x, 0);
});

test('材质继承 Phong 模板的漫反射与镜面色，实例属性优先且合成色不再乘系数', () => {
  const definitions = `Definitions: {
	ObjectType: "Material" {
		PropertyTemplate: "FbxSurfacePhong" {
			Properties70: {
				P: "DiffuseColor", "Color", "", "A",0.8,0.8,0.8
				P: "DiffuseFactor", "Number", "", "A",1
				P: "SpecularColor", "Color", "", "A",0.2,0.2,0.2
			}
		}
	}
	ObjectType: "Model" {
		Count: 1
	}
}`;
  for (const [properties, red] of [
    ['', 204],
    ['P: "DiffuseFactor", "Number", "", "A",0.5', 102],
    ['P: "DiffuseColor", "Color", "", "A",0.6,0,0', 153],
    ['P: "DiffuseFactor", "Number", "", "A",0.5\n			P: "Diffuse", "Vector3D", "Vector", "",0.2,0,0', 51],
  ]) {
    const objects = `	Material: 3, "Material::paint", "" {
		ShadingModel: "phong"
		Properties70: {
			${properties}
		}
	}`;
    const paint = readFbx({objects, links: paintLink}, text => text.replace('Objects: {', definitions + '\nObjects: {')).GetMaterial(0);
    assert.equal(paint.color.r, red);
    assert.equal(paint.specular.r, 51);
  }
});

test('共享几何按各网格节点的偏移、旋转和缩放实例化，父网格几何偏移不传给子网格', () => {
  const model = readFbx({
    modelProperties: `		Properties70: {
			P: "GeometricTranslation", "Vector3D", "Vector", "",40,0,0
		}`,
    objects: `	Model: 3, "Model::second", "Mesh" {
		Properties70: {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,5,0
			P: "GeometricTranslation", "Vector3D", "Vector", "",10,0,0
			P: "GeometricRotation", "Vector3D", "Vector", "",0,0,90
			P: "GeometricScaling", "Vector3D", "Vector", "",1,1,2
		}
	}`,
    links: '	C: "OO",1,3\n	C: "OO",3,2'
  });
  const points = [];
  model.EnumerateVertices(p => points.push([p.x, p.y, p.z].map(Math.round)));
  assert.deepEqual(points, [[41, 2, 3], [42, 2, 3], [41, 3, 3], [8, 6, 6], [8, 7, 6], [7, 6, 6]]);
});

test('半蒙皮网格中未绑定关节的顶点保留原始绑定姿态，不被归一化吸附到零号关节', () => {
  const model = readFbx({
    objects: `	Deformer: 3, "Deformer::skin", "Skin" {
		Version: 101
	}
	Deformer: 4, "SubDeformer::cluster", "Cluster" {
		Indexes: *2 {
			a: 0,1
		}
		Weights: *2 {
			a: 1,1
		}
		Transform: *16 {
			a: 1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1
		}
		TransformLink: *16 {
			a: 1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1
		}
	}
	Model: 5, "Model::bone", "LimbNode" {
		Properties70: {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,0,5
		}
	}`,
    links: `	C: "OO",3,1
	C: "OO",4,3
	C: "OO",5,4
	C: "OO",5,0`
  }, text => text
    .replace('*9', '*12')
    .replace('1,2,3,2,2,3,1,3,3', '0,0,0,2,0,0,2,2,0,0,2,0')
    .replace('*3', '*4')
    .replace('0,1,-3', '0,1,2,-4'));
  const zs = [];
  model.EnumerateVertices(p => zs.push(Math.round(p.z * 1e4) / 1e4));
  // 前两个顶点随关节平移到 z=5，未绑定的另两个顶点仍停留在 z=0。
  assert.ok(zs.includes(5) && zs.includes(0));
  assert.equal(zs.filter(z => z === 5).length, zs.filter(z => z === 0).length);
});

test('二进制 FBX 包含 Z 型无符号字节属性时正常加载并保留三角网格', () => {
  const enc = new TextEncoder();
  const propBytes = (type, value) => {
    if (type === 'S') {
      const s = enc.encode(value);
      const b = new Uint8Array(5 + s.length);
      b[0] = 0x53;
      new DataView(b.buffer).setUint32(1, s.length, true);
      b.set(s, 5);
      return b;
    }
    if (type === 'Z') return new Uint8Array([0x5a, value & 0xff]);
    if (type === 'L') {
      const b = new Uint8Array(9);
      b[0] = 0x4c;
      new DataView(b.buffer).setBigInt64(1, BigInt(value), true);
      return b;
    }
    if (type === 'I') {
      const b = new Uint8Array(5);
      b[0] = 0x49;
      new DataView(b.buffer).setInt32(1, value, true);
      return b;
    }
    if (type === 'd' || type === 'i') {
      const itemSize = type === 'd' ? 8 : 4;
      const b = new Uint8Array(13 + value.length * itemSize);
      const dv = new DataView(b.buffer);
      b[0] = type.charCodeAt(0);
      dv.setUint32(1, value.length, true);
      dv.setUint32(5, 0, true);
      dv.setUint32(9, value.length * itemSize, true);
      value.forEach((v, idx) => (type === 'd' ? dv.setFloat64(13 + idx * 8, v, true) : dv.setInt32(13 + idx * 4, v, true)));
      return b;
    }
    throw new Error(type);
  };
  const concat = arrays => {
    const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
    let off = 0;
    for (const a of arrays) { out.set(a, off); off += a.length; }
    return out;
  };
  const writeNode = (name, props = [], children = [], baseOffset = 0) => {
    const nameBytes = enc.encode(name);
    const propBuf = concat(props);
    const headerLen = 25 + nameBytes.length;
    let cursor = baseOffset + headerLen + propBuf.length;
    const childBufs = [];
    for (const child of children) {
      const built = writeNode(child.name, child.props, child.children, cursor);
      childBufs.push(built);
      cursor += built.length;
    }
    if (children.length > 0) {
      const nullRecord = new Uint8Array(25);
      childBufs.push(nullRecord);
      cursor += 25;
    }
    const header = new Uint8Array(headerLen);
    const dv = new DataView(header.buffer);
    dv.setBigUint64(0, BigInt(cursor), true);
    dv.setBigUint64(8, BigInt(props.length), true);
    dv.setBigUint64(16, BigInt(propBuf.length), true);
    header[24] = nameBytes.length;
    header.set(nameBytes, 25);
    return concat([header, propBuf, ...childBufs]);
  };
  const header = new Uint8Array(27);
  header.set(enc.encode('Kaydara FBX Binary  \0\x1a\0'));
  new DataView(header.buffer).setUint32(23, 7500, true);
  const topNodes = [
    {
      name: 'Definitions',
      children: [{
        name: 'ObjectType',
        props: [propBytes('S', 'Audio')],
        children: [{
          name: 'PropertyTemplate',
          props: [propBytes('S', 'FbxAudio')],
          children: [{
            name: 'Properties70',
            children: [{
              name: 'P',
              props: [propBytes('S', 'Channels'), propBytes('S', 'UByte'), propBytes('S', ''), propBytes('S', ''), propBytes('Z', 2)]
            }]
          }]
        }]
      }]
    },
    {
      name: 'Objects',
      children: [
        {
          name: 'Geometry',
          props: [propBytes('L', 1), propBytes('S', 'face\0\x01Geometry'), propBytes('S', 'Mesh')],
          children: [
            {name: 'Vertices', props: [propBytes('d', [0, 0, 0, 1, 0, 0, 0, 1, 0])]},
            {name: 'PolygonVertexIndex', props: [propBytes('i', [0, 1, -3])]}
          ]
        },
        {
          name: 'Model',
          props: [propBytes('L', 2), propBytes('S', 'part\0\x01Model'), propBytes('S', 'Mesh')],
          children: [{name: 'Version', props: [propBytes('I', 232)]}]
        }
      ]
    },
    {
      name: 'Connections',
      children: [
        {name: 'C', props: [propBytes('S', 'OO'), propBytes('L', 1), propBytes('L', 2)]},
        {name: 'C', props: [propBytes('S', 'OO'), propBytes('L', 2), propBytes('L', 0)]}
      ]
    }
  ];
  let cursor = header.length;
  const parts = [header];
  for (const n of topNodes) {
    const built = writeNode(n.name, n.props, n.children, cursor);
    parts.push(built);
    cursor += built.length;
  }
  parts.push(new Uint8Array(25));
  const fbxBuffer = concat(parts).buffer;
  const importer = new ImporterThreeFbx();
  importer.model = new Model();
  importer.ResetContent();
  const scene = importer.CreateLoader(new LoadingManager()).parse(fbxBuffer, '');
  importer.OnThreeObjectsLoaded(scene, () => {});
  assert.equal(importer.GetModel().TriangleCount(), 1);
});

test('FBX 6100 ASCII（无注释头、Properties60、内嵌网格与名称连接）正常导入', () => {
  const fbx6Ascii = `FBXHeaderExtension:  {
	FBXHeaderVersion: 1003
	FBXVersion: 6100
}
Objects:  {
	Model: "Model::Box", "Mesh" {
		Version: 232
		Properties60:  {
			Property: "Lcl Translation", "Lcl Translation", "A+",10,0,0
		}
		Vertices: 0,0,0,2,0,0,0,3,0
		PolygonVertexIndex: 0,1,-3
		LayerElementNormal: 0 {
			Version: 101
			MappingInformationType: "ByPolygonVertex"
			ReferenceInformationType: "Direct"
			Normals: 0,0,1,0,0,1,0,0,1
		}
	}
	Material: "Material::Red", "" {
		ShadingModel: "phong"
		Properties60:  {
			Property: "DiffuseColor", "ColorRGB", "",1,0,0
		}
	}
	GlobalSettings:  {
		Version: 1000
		Properties60:  {
			Property: "UpAxis", "int", "",1
			Property: "UpAxisSign", "int", "",1
			Property: "FrontAxis", "int", "",2
			Property: "FrontAxisSign", "int", "",1
			Property: "CoordAxis", "int", "",0
			Property: "CoordAxisSign", "int", "",1
		}
	}
}
Connections:  {
	Connect: "OO", "Model::Box", "Model::Scene"
	Connect: "OO", "Material::Red", "Model::Box"
}`;
  const importer = new ImporterThreeFbx();
  importer.model = new Model();
  importer.ResetContent();
  const scene = importer.CreateLoader(new LoadingManager()).parse(new TextEncoder().encode(fbx6Ascii).buffer, '');
  importer.OnThreeObjectsLoaded(scene, () => {});
  const model = importer.GetModel();
  assert.equal(model.TriangleCount(), 1);
  assert.deepEqual(firstPosition(model), [10, 0, 0]);
  assert.equal(model.GetMaterial(0).color.r, 255);
  assert.equal(model.GetMaterial(0).color.g, 0);
});

test('FBX 6100 二进制（含内嵌网格与 Skin/Cluster 蒙皮连接）正常导入并应用骨骼位移', () => {
  const enc = new TextEncoder();
  const prop = (type, value) => {
    if (type === 'S') {
      const s = enc.encode(value);
      const b = new Uint8Array(5 + s.length);
      b[0] = 0x53;
      new DataView(b.buffer).setUint32(1, s.length, true);
      b.set(s, 5);
      return b;
    }
    if (type === 'I') {
      const b = new Uint8Array(5);
      b[0] = 0x49;
      new DataView(b.buffer).setInt32(1, value, true);
      return b;
    }
    if (type === 'D') {
      const b = new Uint8Array(9);
      b[0] = 0x44;
      new DataView(b.buffer).setFloat64(1, value, true);
      return b;
    }
    throw new Error(type);
  };
  const concat = arrays => {
    const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
    let off = 0;
    for (const a of arrays) { out.set(a, off); off += a.length; }
    return out;
  };
  const writeNode6 = (name, props = [], children = [], baseOffset = 0) => {
    const nameBytes = enc.encode(name);
    const propBuf = concat(props);
    const headerLen = 13 + nameBytes.length;
    let cursor = baseOffset + headerLen + propBuf.length;
    const childBufs = [];
    for (const child of children) {
      const built = writeNode6(child.name, child.props, child.children, cursor);
      childBufs.push(built);
      cursor += built.length;
    }
    if (children.length > 0) {
      childBufs.push(new Uint8Array(13));
      cursor += 13;
    }
    const header = new Uint8Array(headerLen);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, cursor, true);
    dv.setUint32(4, props.length, true);
    dv.setUint32(8, propBuf.length, true);
    header[12] = nameBytes.length;
    header.set(nameBytes, 13);
    return concat([header, propBuf, ...childBufs]);
  };
  const header = new Uint8Array(27);
  header.set(enc.encode('Kaydara FBX Binary  \0\x1a\0'));
  new DataView(header.buffer).setUint32(23, 6100, true);
  const idMat = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1].map(v => prop('D', v));
  const topNodes = [
    {
      name: 'Objects',
      children: [
        {
          name: 'Model',
          props: [prop('S', 'MeshA\0\x01Model'), prop('S', 'Mesh')],
          children: [
            {name: 'Vertices', props: [0,0,0, 1,0,0, 0,1,0].map(v => prop('D', v))},
            {name: 'PolygonVertexIndex', props: [0,1,-3].map(v => prop('I', v))}
          ]
        },
        {
          name: 'Model',
          props: [prop('S', 'BoneA\0\x01Model'), prop('S', 'LimbNode')],
          children: [{
            name: 'Properties60',
            children: [{
              name: 'Property',
              props: [prop('S', 'Lcl Translation'), prop('S', 'Lcl Translation'), prop('S', 'A+'), prop('D', 0), prop('D', 4), prop('D', 0)]
            }]
          }]
        },
        {
          name: 'Deformer',
          props: [prop('S', 'SkinA\0\x01Deformer'), prop('S', 'Skin')]
        },
        {
          name: 'Deformer',
          props: [prop('S', 'ClusterA\0\x01SubDeformer'), prop('S', 'Cluster')],
          children: [
            {name: 'Indexes', props: [0,1,2].map(v => prop('I', v))},
            {name: 'Weights', props: [1,1,1].map(v => prop('D', v))},
            {name: 'Transform', props: idMat},
            {name: 'TransformLink', props: idMat}
          ]
        }
      ]
    },
    {
      name: 'Connections',
      children: [
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'MeshA\0\x01Model'), prop('S', 'Scene\0\x01Model')]},
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'BoneA\0\x01Model'), prop('S', 'Scene\0\x01Model')]},
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'SkinA\0\x01Deformer'), prop('S', 'MeshA\0\x01Model')]},
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'ClusterA\0\x01SubDeformer'), prop('S', 'SkinA\0\x01Deformer')]},
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'BoneA\0\x01Model'), prop('S', 'ClusterA\0\x01SubDeformer')]}
      ]
    }
  ];
  let cursor = header.length;
  const parts = [header];
  for (const n of topNodes) {
    const built = writeNode6(n.name, n.props, n.children, cursor);
    parts.push(built);
    cursor += built.length;
  }
  parts.push(new Uint8Array(13));
  const importer = new ImporterThreeFbx();
  importer.model = new Model();
  importer.ResetContent();
  const scene = importer.CreateLoader(new LoadingManager()).parse(concat(parts).buffer, '');
  importer.OnThreeObjectsLoaded(scene, () => {});
  const model = importer.GetModel();
  assert.equal(model.TriangleCount(), 1);
  assert.deepEqual(firstPosition(model), [0, 4, 0]);
});

test('FBX 含退化二顶点边多边形和零权重变形目标时不产生 NaN 顶点', () => {
  const model = readFbx({
    objects: `	Deformer: 3, "Deformer::blend", "BlendShape" {
		Version: 100
	}
	Deformer: 4, "SubDeformer::ch", "BlendShapeChannel" {
		Version: 100
		DeformPercent: 0
		FullWeights: *1 {
			a: 0
		}
	}
	Geometry: 5, "Geometry::shape", "Shape" {
		Indexes: *1 {
			a: 0
		}
		Vertices: *3 {
			a: 0,1,0
		}
	}`,
    links: `	C: "OO",3,1
	C: "OO",4,3
	C: "OO",5,4`
  }, text => text
    .replace('PolygonVertexIndex: *3 {\n\t\t\ta: 0,1,-3', 'PolygonVertexIndex: *5 {\n\t\t\ta: 0,-2,0,1,-3'));
  assert.equal(model.TriangleCount(), 1);
  let nonFinite = 0;
  model.EnumerateVertices(p => {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) nonFinite++;
  });
  assert.equal(nonFinite, 0);
});

test('FBX 缺少法线数组或缺少 Model 节点时安全跳过而不抛错', () => {
  const noNormals = readFbx({}, text => text.replace(
    'PolygonVertexIndex: *3 {\n\t\t\ta: 0,1,-3\n\t\t}',
    `PolygonVertexIndex: *3 {
			a: 0,1,-3
		}
		LayerElementNormal: 0 {
			Version: 101
			MappingInformationType: "ByPolygonVertex"
			ReferenceInformationType: "Direct"
		}`
  ));
  assert.equal(noNormals.TriangleCount(), 1);

  const emptyScene = `FBXHeaderExtension:  {
	FBXVersion: 7500
}
Objects:  {
	Geometry: 1, "Geometry::orphan", "Mesh" {
		Vertices: *9 {
			a: 0,0,0,1,0,0,0,1,0
		}
		PolygonVertexIndex: *3 {
			a: 0,1,-3
		}
	}
}
Connections:  {
}`;
  const importer = new ImporterThreeFbx();
  importer.model = new Model();
  importer.ResetContent();
  const scene = importer.CreateLoader(new LoadingManager()).parse(new TextEncoder().encode(emptyScene).buffer, '');
  assert.equal(scene.children.length, 0);
});

test('FBX 7500 NURBS 曲面（开放与周期形态）按控制点精确采样生成网格', () => {
  const nurbsFbx = `FBXHeaderExtension:  {
	FBXVersion: 7500
}
Objects:  {
	Geometry: 1, "Geometry::patch", "NurbsSurface" {
		Dimensions: 2, 2
		NurbsSurfaceOrder: 2, 2
		KnotVectorU: *4 {
			a: 0,0,1,1
		}
		KnotVectorV: *4 {
			a: 0,0,1,1
		}
		Form: "Open", "Open"
		Points: *16 {
			a: 0,0,2,1, 4,0,2,1, 0,6,2,1, 4,6,2,1
		}
	}
	Model: 2, "Model::patch", "NurbsSurface" {
		Version: 232
		Properties70: {
		}
	}
}
Connections:  {
	C: "OO",1,2
	C: "OO",2,0
}`;
  const importer = new ImporterThreeFbx();
  importer.model = new Model();
  importer.ResetContent();
  const scene = importer.CreateLoader(new LoadingManager()).parse(new TextEncoder().encode(nurbsFbx).buffer, '');
  importer.OnThreeObjectsLoaded(scene, () => {});
  const model = importer.GetModel();
  assert.ok(model.TriangleCount() > 100);
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity;
  model.EnumerateVertices(p => {
    minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
    minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
    minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z);
  });
  assert.ok(Math.abs(minX - 0) < 1e-4 && Math.abs(maxX - 4) < 1e-4);
  assert.ok(Math.abs(minY - 0) < 1e-4 && Math.abs(maxY - 6) < 1e-4);
  assert.ok(Math.abs(minZ - 2) < 1e-4 && Math.abs(maxZ - 2) < 1e-4);
});

test('FBX 6100 独立 Geometry 的 NURBS 曲面与空曲线升级后正常生成几何', () => {
  const enc = new TextEncoder();
  const prop = (type, value) => {
    if (type === 'S') {
      const s = enc.encode(value);
      const b = new Uint8Array(5 + s.length);
      b[0] = 0x53;
      new DataView(b.buffer).setUint32(1, s.length, true);
      b.set(s, 5);
      return b;
    }
    if (type === 'I') {
      const b = new Uint8Array(5);
      b[0] = 0x49;
      new DataView(b.buffer).setInt32(1, value, true);
      return b;
    }
    if (type === 'D') {
      const b = new Uint8Array(9);
      b[0] = 0x44;
      new DataView(b.buffer).setFloat64(1, value, true);
      return b;
    }
    throw new Error(type);
  };
  const concat = arrays => {
    const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
    let off = 0;
    for (const a of arrays) { out.set(a, off); off += a.length; }
    return out;
  };
  const writeNode6 = (name, props = [], children = [], baseOffset = 0) => {
    const nameBytes = enc.encode(name);
    const propBuf = concat(props);
    const headerLen = 13 + nameBytes.length;
    let cursor = baseOffset + headerLen + propBuf.length;
    const childBufs = [];
    for (const child of children) {
      const built = writeNode6(child.name, child.props, child.children, cursor);
      childBufs.push(built);
      cursor += built.length;
    }
    if (children.length > 0) {
      childBufs.push(new Uint8Array(13));
      cursor += 13;
    }
    const header = new Uint8Array(headerLen);
    const dv = new DataView(header.buffer);
    dv.setUint32(0, cursor, true);
    dv.setUint32(4, props.length, true);
    dv.setUint32(8, propBuf.length, true);
    header[12] = nameBytes.length;
    header.set(nameBytes, 13);
    return concat([header, propBuf, ...childBufs]);
  };
  const header = new Uint8Array(27);
  header.set(enc.encode('Kaydara FBX Binary  \0\x1a\0'));
  new DataView(header.buffer).setUint32(23, 6100, true);
  const topNodes = [
    {
      name: 'Objects',
      children: [
        {
          name: 'Geometry',
          props: [prop('S', 'SurfA\0\x01Geometry'), prop('S', 'NurbsSurface')],
          children: [
            {name: 'Dimensions', props: [prop('I', 2), prop('I', 2)]},
            {name: 'NurbsSurfaceOrder', props: [prop('I', 2), prop('I', 2)]},
            {name: 'KnotVectorU', props: [0, 0, 1, 1].map(v => prop('D', v))},
            {name: 'KnotVectorV', props: [0, 0, 1, 1].map(v => prop('D', v))},
            {name: 'Form', props: [prop('S', 'Open'), prop('S', 'Open')]},
            {name: 'Points', props: [0,0,0,1, 3,0,0,1, 0,5,0,1, 3,5,0,1].map(v => prop('D', v))}
          ]
        },
        {
          name: 'Model',
          props: [prop('S', 'SurfA\0\x01Model'), prop('S', 'NurbsSurface')],
          children: []
        },
        {
          name: 'Model',
          props: [prop('S', 'EmptyCurve\0\x01Model'), prop('S', 'NurbsCurve')],
          children: []
        }
      ]
    },
    {
      name: 'Connections',
      children: [
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'SurfA\0\x01Geometry'), prop('S', 'SurfA\0\x01Model')]},
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'SurfA\0\x01Model'), prop('S', 'Scene\0\x01Model')]},
        {name: 'Connect', props: [prop('S', 'OO'), prop('S', 'EmptyCurve\0\x01Model'), prop('S', 'Scene\0\x01Model')]}
      ]
    }
  ];
  let cursor = header.length;
  const parts = [header];
  for (const n of topNodes) {
    const built = writeNode6(n.name, n.props, n.children, cursor);
    parts.push(built);
    cursor += built.length;
  }
  parts.push(new Uint8Array(13));
  const importer = new ImporterThreeFbx();
  importer.model = new Model();
  importer.ResetContent();
  const scene = importer.CreateLoader(new LoadingManager()).parse(concat(parts).buffer, '');
  importer.OnThreeObjectsLoaded(scene, () => {});
  const model = importer.GetModel();
  assert.ok(model.TriangleCount() > 100);
  let maxX = -Infinity, maxY = -Infinity;
  model.EnumerateVertices(p => { maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); });
  assert.ok(Math.abs(maxX - 3) < 1e-4 && Math.abs(maxY - 5) < 1e-4);
});
