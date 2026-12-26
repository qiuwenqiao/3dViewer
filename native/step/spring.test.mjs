//////////////////////////////////////////////////////////////////////////
//Desc:  运行本地 STEP 转换程序并从预览 GLB 的实际三角网格检查弹簧中段和内螺纹通孔。
//Note:  从仓库根目录运行 node native/step/spring.test.mjs <swz-step 可执行文件路径>。
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, mkdirSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {ImporterGltf} from '../../source/engine/import/importergltf.js';
import {RGBColor} from '../../source/engine/model/color.js';
import {CalculateSurfaceArea} from '../../source/engine/model/quantities.js';

const cwd = resolve('target/step/spring-test');
mkdirSync(cwd, {recursive: true});

//////////////////////////////////////////////////////////////////////////
//Desc:  转换指定 STEP 样本并读取实际生成的 GLB 模型。
//Params: [IN] name 测试样本的文件名（不含扩展名）
//Result: 以米为单位的预览模型，转换或解析失败时抛出异常
async function convert(name) {
  copyFileSync('tests/fixtures/' + name + '.step', resolve(cwd, 'input'));
  execFileSync(resolve(process.argv[2]), [], {cwd, input: '1', windowsHide: true});
  const bytes = readFileSync(resolve(cwd, 'preview.glb'));
  const importer = new ImporterGltf();
  await new Promise((resolve, reject) => importer.Import('preview.glb', 'glb',
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), {
      getDefaultMaterialColor: () => new RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new RGBColor(0, 0, 0),
      onSuccess: resolve,
      onError: () => reject(new Error(importer.GetErrorMessage())),
      onComplete: () => {},
    }));
  return importer.GetModel();
}

// GLB 以米为单位，FreeCAD 实体表面积为 562.7424 平方毫米。
const area = CalculateSurfaceArea(await convert('spring')) * 1e6;
assert.ok(Math.abs(area - 562.7424) < 562.7424 * 0.02, `弹簧表面积异常，实测 ${area} mm²`);

// 从六角隔离柱截取的螺纹侧面。顶点均在孔外时，错误连边仍可能横穿孔内。
const mesh = (await convert('thread')).GetMesh(0);
let radius = Infinity;
for (let i = 0; i < mesh.TriangleCount(); ++i) {
  const {v0, v1, v2} = mesh.GetTriangle(i);
  const points = [v0, v1, v2].map(index => mesh.GetVertex(index));
  for (let k = 0; k < 3; ++k) {
    const a = points[k], b = points[(k + 1) % 3];
    radius = Math.min(radius, Math.hypot(a.x + b.x, a.y + b.y) * 500);
  }
}
assert.ok(radius > 0.98 && radius < 1.02, '螺纹内半径异常，实测 ' + radius + ' mm');
