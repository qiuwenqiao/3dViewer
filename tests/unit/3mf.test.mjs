//////////////////////////////////////////////////////////////////////////
//Desc:  验证 3MF 装配的仿射矩阵在刷新渲染场景时保持不变。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {Model} from '../../source/engine/model/model.js';
import {Node} from '../../source/engine/model/node.js';
import {Matrix} from '../../source/engine/geometry/matrix.js';
import {Transformation} from '../../source/engine/geometry/transformation.js';
import {ThreeNodeTree} from '../../source/engine/threejs/threeconverter.js';

test('3MF 组件错切和构建项平移共同作用于渲染顶点', () => {
  const model = new Model();
  const item = new Node();
  const part = new Node();
  model.GetRootNode().AddChildNode(item);
  item.AddChildNode(part);
  item.SetTransformation(new Transformation(new Matrix([1,0,0,0, 0,1,0,0, 0,0,1,0, 40,140,50,1])));
  part.SetTransformation(new Transformation(new Matrix([1,0,0,0, 0,0.5,1,0, 0,0,1,0, 0,0,0,1])));
  const root = new THREE.Group();
  const tree = new ThreeNodeTree(model, root);
  root.updateMatrixWorld(true);
  const vertex = new THREE.Vector3(0, 10, 1).applyMatrix4(tree.GetThreeNode(part.GetId()).matrixWorld);
  assert.deepEqual(vertex.toArray(), [40, 145, 61]);
});
