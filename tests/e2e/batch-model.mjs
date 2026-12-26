//////////////////////////////////////////////////////////////////////////
//Desc:  用站点实际导入器读取两批回归原件，向独立用例提供浏览器内的模型和装配尺寸。
import {readFileSync} from 'node:fs';
import {gunzipSync} from 'node:zlib';

//////////////////////////////////////////////////////////////////////////
//Desc:  载入原始模型，保留浏览器端对象供逐面检查，不传输整个三角网格。
//Params: [IN] page 当前测试的独立页面
//        [IN] file 相对 tests/fixtures 的样本名，大型文本原件用 gzip 无损存放
//Result: 已完成解析的模型句柄，失败时报告文件名和导入错误
export async function loadSample(page, file) {
  const bytes = readFileSync(new URL('../fixtures/' + file, import.meta.url));
  const name = file.replace(/\.gz$/, '');
  await page.goto('/3d/website/index.html');
  await page.waitForFunction(() => Boolean(window.modelViewer));
  await page.route('**/3d/test-model', route => route.fulfill({
    contentType: 'application/octet-stream', body: name === file ? bytes : gunzipSync(bytes)
  }));
  return page.evaluateHandle(async name => {
    const engine = window.OV.Engine;
    const ext = name.split('.').pop();
    const readers = {
      stp: engine.ImporterOcct, step: engine.ImporterOcct, sldprt: window.PartImporter,
      '3mf': engine.ImporterThree3mf, fbx: engine.ImporterThreeFbx, ifc: engine.ImporterIfc
    };
    const importer = new readers[ext]();
    const data = await (await fetch('/3d/test-model')).arrayBuffer();
    await new Promise((resolve, reject) => importer.Import(name, ext, data, {
      getDefaultMaterialColor: () => new engine.RGBColor(200, 200, 200),
      getDefaultLineMaterialColor: () => new engine.RGBColor(0, 0, 0),
      getFileBuffer: () => null, onComplete: () => {}, onSuccess: resolve,
      onError: () => reject(new Error(name + ' ' + importer.GetErrorMessage()))
    }));
    return importer.GetModel();
  }, name);
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按装配变换后的实际顶点量测各零件，保留有向体积以识别镜像翻面。
//Params: [IN] model 已加载的浏览器模型句柄
//Result: 实例名称、面数、世界包围盒、尺寸、表面积及有向体积，单位沿用导入器
export async function measure(model) {
  return model.evaluate(model => {
    const engine = window.OV.Engine;
    const parts = [];
    model.EnumerateMeshInstances(instance => {
      const {min, max} = engine.GetBoundingBox(instance);
      parts.push({
        name: instance.mesh.GetName(), triangles: instance.TriangleCount(),
        bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
        size: [max.x - min.x, max.y - min.y, max.z - min.z],
        area: engine.CalculateSurfaceArea(instance), volume: engine.CalculateVolume(instance)
      });
    });
    return parts;
  });
}
