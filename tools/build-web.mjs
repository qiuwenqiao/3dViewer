//////////////////////////////////////////////////////////////////////////
//Desc:  打包 Online3DViewer 引擎与守望者网页层，输出与线上一致的本地预览静态资源。
import {build} from 'esbuild';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const outDir = join(root, 'build', 'website_dev');

// 采集与提交检查都会打包网页。先生成完整文件，避免并发回放在截断和写入之间读到空脚本。
export async function buildFiles(options) {
  const {outputFiles} = await build({...options, write: false});
  for (const {path, contents} of outputFiles) {
    if (existsSync(path) && readFileSync(path).equals(contents)) continue;
    const tmp = path + '.' + process.pid + '.tmp';
    writeFileSync(tmp, contents);
    // Windows 可能在静态服务读取旧版本时暂时拒绝替换。
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path);
        break;
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM','EBUSY'].includes(error.code) || attempt === 10) throw error;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
  }
}

if (import.meta.main) {
  mkdirSync(outDir, {recursive: true});

  const banner = [
    '//////////////////////////////////////////////////////////////////////////',
    '//Desc:  Online3DViewer 0.18.0 网页预览包，按页面语言加载守望者简体中文术语，标题和树节点名称按纯文本显示。',
    '//Note:  Panel.Show 展开时由样式表决定布局，左右面板未保存偏好时默认收起。',
    '//Note:  ViewerMainModel.GetBoundingBox 使用 setFromObject(mesh, true) 按实际顶点取景，避免旋转装配件的局部包围盒放大取景范围。',
  ].join('\n');

  await buildFiles({
    entryPoints: [join(root, 'source', 'website', 'index.js')],
    bundle: true,
    minify: true,
    globalName: 'OV',
    banner: {js: banner},
    loader: {
      '.ttf': 'file',
      '.woff': 'file',
      '.svg': 'file',
    },
    outfile: join(outDir, 'o3dv.website.min.js'),
  });

  // Verify output exists and is non-empty
  const jsPath = join(outDir, 'o3dv.website.min.js');
  const cssPath = join(outDir, 'o3dv.website.min.css');
  if (readFileSync(jsPath).length < 100_000 || readFileSync(cssPath).length < 1_000) {
    throw new Error('Web bundle build produced unexpectedly small output');
  }
  console.log('Built web bundle:', dirname(jsPath));

  // 范围输入的格式预处理与 OCCT 在同一工作线程进行，只加载当前格式的代码。
  for (const [name, contents] of [
    ['iges', "export {PrepareIges, ApplyIgesDirectory} from './iges.js'; export {VisitIgesCurves} from './igescurves.js';"],
    ['step', "export {PrepareStepGeometry} from './stepgeometry.js'; export {RestoreStepStyles} from './stepstyles.js';"],
  ]) {
    await buildFiles({
      stdin: {
        contents,
        resolveDir: join(root, 'source', 'engine', 'import'),
      },
      bundle: true,
      format: 'esm',
      minify: true,
      outfile: join(outDir, name + '-worker.js'),
    });
  }
}
