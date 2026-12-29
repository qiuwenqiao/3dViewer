import {readFileSync, writeFileSync} from 'node:fs';
import {basename, join} from 'node:path';

const esc = value => String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const labels = {global: '全局', hd: '高清', local: '局部'};

export function writeAdaptivePage(report) {
  const {root, levels, failures} = report;
  const read = (...parts) => JSON.parse(readFileSync(join(root,...parts),'utf8'));
  const shots = level => new Map(read(level,'plan.json').map(j => [j.sha256, j.shots]));
  const local = levels.local ? shots('local') : new Map();
  let page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<title>Inventor 三级视觉回归</title><style>
body{background:#0d1422;color:#ebf2ff;font:16px/1.65 system-ui;max-width:1160px;margin:3% auto;padding:0 16px}
nav{position:sticky;top:0;background:#0d1422;padding:10px 0;z-index:2}
a{color:#86d8ff;text-decoration:none} h2{margin-top:52px;scroll-margin-top:70px}
article{margin:28px 0} b{color:#86e7cd} em{color:#ffbb82;font-style:normal} small{color:#aec1d7}
section{display:grid;grid-template-columns:1fr 1fr;gap:6px}section a{position:relative;overflow:hidden;background:#1e293b}
img{display:block;width:100%}i{position:absolute;outline:2px solid #ffd27b;pointer-events:none}
</style><h1>Inventor 三级视觉回归 · ${report.verdict === 'passed' ? '通过' : '未通过'}</h1>
${report.meshReplay?.length ? '<p>IAM / IPN 通过 Inventor 场景网格回放，未验证原件解析与材质，待复核。</p>' : ''}
<p>左图为 Inventor 2027.2 只读版，右图为查看器。点击图片打开原始 PNG。高清图上的黄色框标出局部取景范围。差异图中的红色包含着色差异。</p>
<nav>${Object.entries(levels).map(([k,s]) => `<a href="#${k}">${labels[k]}　${s.compared} 组 · ${s.matched} 匹配 · ${s.pending} 待复核</a>`).join('　　 ')}
　<a href="adaptive-report.json">汇总 JSON</a></nav>`;
  for (const failure of failures) page += '<p><em>'+esc(JSON.stringify(failure))+'</em></p>';
  for (const level of Object.keys(levels)) {
    const plan = shots(level);
    page += `<h2 id="${level}">${labels[level]}　<a href="${level}/model-report.json">审计记录</a> · <a href="${level}/plan.json">采集计划</a></h2>`;
    for (const f of read(level,'model-report.json').frames) {
      const shot = plan.get(f.id)?.find(s => s.view === f.view);
      const note = shot?.reason ?? shot?.reasons?.join(' · ') ?? '';
      const m = f.metrics;
      const boxes = level === 'hd' ? (local.get(f.id) ?? []).filter(s => s.axis === f.view).map(s =>
        `<i style="left:${100*(s.x-.5/s.zoom)}%;top:${100*(s.y-.5/s.zoom)}%;width:${100/s.zoom}%;height:${100/s.zoom}%"></i>`).join('') : '';
      const link = folder => {
        const path = level+'/'+folder+'/primary/'+f.id+'/'+encodeURIComponent(f.view)+'.png';
        return `<a href="${path}"><img loading="lazy" src="${path}">${boxes}</a>`;
      };
      const status = f.status === 'matched' ? '<b>匹配</b>' : '<em>'+esc(f.status)+'</em>';
      const diff = f.diffStrip ? `<a href="${level}/diffs/${encodeURIComponent(basename(f.diffStrip))}">差异图</a>` : '';
      const findings = Object.entries(f.evidence?.findings ?? {}).map(([kind,value]) =>
        kind === 'modelIntegrity' ? value.join(' ') : kind+' '+JSON.stringify(value)).join(' · ');
      page += `<article>${esc(basename(f.file))}　${esc(f.view)}　${shot?.zoom > 1 ? shot.zoom+'×' : ''}　${status}　${diff}
        <br><small>${esc(note)}　${m ? 'IoU '+m.iou+'%　覆盖率 '+m.coverage+'%　精确率 '+m.precision+'%' : ''}
        <br>${esc(f.error ?? findings)}</small>${m ? '<section>'+link('library')+link('viewer')+'</section>' : ''}</article>`;
    }
  }
  writeFileSync(join(root,'index.html'), page+'</html>');
}
