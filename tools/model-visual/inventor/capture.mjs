//////////////////////////////////////////////////////////////////////////
//Desc:  独立验证 Inventor 只读插件的批量采集结果，不写入正式视觉基准库。
//Note:  node capture.mjs prepare 输出目录 原件1.ipt 原件2.ipt，插件运行后用 check 输出目录。
import {existsSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import {extname, join, resolve} from 'node:path';
import {PNG} from 'pngjs';
import {BACKGROUND_RGB, FRAME_SIZE, canonicalViewAxes, orthonormalBasis} from '../formats.mjs';
import {classifyForeground} from '../compare.mjs';
import {sha256File} from '../library.mjs';

const [mode, directory, ...files] = process.argv.slice(2);
if (!directory || !['prepare', 'check'].includes(mode)) throw new Error('请输入 prepare 输出目录 IPT文件... 或 check 输出目录');
const root = resolve(directory);
const jobPath = join(root, 'job.json');
// PartImporter 继承 ImporterOcct 的 Y 向上约定，统一使用回放器的正交基。
const views = Object.entries(canonicalViewAxes('Y')).map(([view, {normal, upHint}]) => ({
  view, ...orthonormalBasis(normal, upHint),
}));

//////////////////////////////////////////////////////////////////////////
//Desc:  为每份原件创建独立的空目录，避免上次的 PNG 被当成本批结果。
function prepare() {
  if (!files.length) throw new Error('缺少 IPT 文件');
  const items = files.map((path, i) => {
    const file = resolve(path);
    if (extname(file).toLowerCase() !== '.ipt') throw new Error('仅接受 IPT 文件 ' + file);
    return {file, sha256: sha256File(file), outDir: join(root, String(i + 1).padStart(3, '0'))};
  });
  mkdirSync(root);
  for (const item of items) mkdirSync(item.outDir);
  writeFileSync(jobPath, JSON.stringify({views, size: FRAME_SIZE, rgb: BACKGROUND_RGB, items}, null, 2));
}

//////////////////////////////////////////////////////////////////////////
//Desc:  检查原图的分辨率、背景及非空轮廓，拒绝空图和明显裁切。
//Params: [IN] path 插件直接导出的 PNG
//Result: 前景像素数，未通过检查则抛出具体错误。
function checkPng(path) {
  const image = PNG.sync.read(readFileSync(path));
  const {width, height, data} = image;
  if (width !== FRAME_SIZE[0] || height !== FRAME_SIZE[1]) throw new Error('图片尺寸不符');
  const {ink} = classifyForeground(image);
  if (!ink) throw new Error('没有前景');
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (x && y && x < width - 1 && y < height - 1) continue;
      const offset = (y * width + x) * 4;
      if (data[offset + 3] !== 255 || BACKGROUND_RGB.some((v, i) => Math.abs(data[offset + i] - v) > 1))
        throw new Error('边界背景异常或模型被裁切 ' + x + ',' + y);
    }
  }
  return ink;
}

//////////////////////////////////////////////////////////////////////////
//Desc:  按原件及视角汇总实际输出，保留宿主、打开文件和单视角失败原因。
function check() {
  const {items} = JSON.parse(readFileSync(jobPath, 'utf8'));
  const results = [];
  for (const {file, sha256, outDir} of items) {
    const receipt = join(outDir, existsSync(join(outDir, 'frames.json')) ? 'frames.json' : 'partial.json');
    const unchanged = existsSync(file) && sha256File(file) === sha256;
    for (const {view} of views) {
      const result = {file, engine: 'Inventor 2027.2 Read-Only', view};
      try {
        for (const error of [join(root, 'error.txt'), join(outDir, 'error.txt'), join(outDir, view + '.error.txt')]) {
          if (existsSync(error)) throw new Error(readFileSync(error, 'utf8'));
        }
        if (!existsSync(join(root, 'done.json'))) throw new Error('只读插件未完成本批采集');
        if (!unchanged) throw new Error('原件丢失或内容发生变化');
        const meta = JSON.parse(readFileSync(receipt, 'utf8'));
        const frame = meta.frames.find(f => f.view === view);
        if (meta.engine !== result.engine || meta.file !== file || !(frame?.unit > 0))
          throw new Error('缺少有效取景记录');
        const path = join(outDir, view + '.png');
        result.pixels = checkPng(path);
        result.png = sha256File(path);
      } catch (ex) {
        result.error = ex.message;
        process.exitCode = 1;
      }
      results.push(result);
    }
  }
  writeFileSync(join(root, 'results.json'), JSON.stringify(results, null, 2));
  console.table(results.map(({file, view, pixels, error}) => ({file, view, pixels, error})));
}

if (mode === 'prepare') prepare();
else check();
