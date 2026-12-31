import test from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {formatRule, ENGINES} from './formats.mjs';
import {verifyInventorMesh} from './replay.mjs';
import {sha256Bytes} from './library.mjs';
import assert from 'node:assert/strict';
import {PNG} from 'pngjs';
import {compareModelImages} from './compare.mjs';
import {hdPlan, hdPlans, localPlan} from './inventor/plan.mjs';
import {validateFrame, views} from './inventor/validate.mjs';

test('独立采集重复列出同一 IPT 时按各自的目录报告四视角错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'swz-inventor-'));
  const file = join(dir, 'sample.ipt');
  const batch = join(dir, 'batch');
  const cli = fileURLToPath(new URL('./inventor/capture.mjs', import.meta.url));
  const run = (mode, ...args) => spawnSync(process.execPath, [cli, mode, batch, ...args], {encoding: 'utf8'});
  writeFileSync(file, 'fixture');
  const prepared = run('prepare', file, file);
  assert.equal(prepared.status, 0, prepared.stderr);
  writeFileSync(join(batch, 'host.json'), JSON.stringify({
    edition: 'kProductEditionInventorRO', Major: 31, Minor: 2, internalBuild: 312334000, build: 334,
  }));
  writeFileSync(join(batch, 'done.json'), JSON.stringify({build: 334}));
  for (const id of ['001', '002']) writeFileSync(join(batch, id, 'error.txt'), 'open ' + id);
  assert.equal(run('check').status, 1);
  const rows = JSON.parse(readFileSync(join(batch, 'results.json'), 'utf8'));
  assert.deepEqual(rows.map(r => [r.view, r.error]),
    ['001', '002'].flatMap(id => views.map(({view}) => [view, 'open ' + id])));
});

test('IPT 简单模型只采全局，复杂度、细小投影、轮廓偏差与告警可独立升级', () => {
  const plain = {triangleCount: 100};
  const clean = {metrics: {nativeInk: 10000, iou: 99}};
  assert.deepEqual(hdPlan(plain, [clean]), []);
  for (const [summary, frame] of [
    [{triangleCount: 20000}, clean], [{warning: '精度未确认'}, clean],
    [plain, {metrics: {nativeInk: 1000}}], [plain, {metrics: {iou: 85}}],
    [plain, {evidence: {regions: [1]}}],
  ]) {
    const shots = hdPlan(summary, [frame]);
    assert.deepEqual(shots.map(s => s.view), ['iso','front','right','top']);
    assert.ok(shots.every(s => s.size[0] === 2048 && s.zoom === 1));
  }
});

test('IPT 全局空白或前景不足时保留错误并安排四个高清视角', () => {
  const image = new PNG({width: 512, height: 512});
  const shot = views[1];
  const center = [0,0,0];
  const frame = {...shot, size: [512,512], center, unit: 11.2/512,
    actual: {width: 11.2, height: 11.2, perspective: false, target: center, eye: [0,0,20], up: shot.up}};
  for (const nativeInk of [0, 1, 23]) {
    image.data.fill(Buffer.from([30,41,59,255]));
    image.data.fill(255, 512*256*4+400, 512*256*4+400+4*nativeInk);
    assert.throws(() => nativeInk
      ? compareModelImages(image, image, {engine: ENGINES.INVENTOR})
      : validateFrame(frame, {min: [-5,-5,-5], max: [5,5,5]}, PNG.sync.write(image)), err => {
      assert.match(err.message, /前景/);
      assert.equal(err.nativeInk, nativeInk);
      const failure = {sha256: 'thin', view: shot.view, error: err.message, nativeInk: err.nativeInk};
      const plans = hdPlans([{sha256: 'thin'}, {sha256: 'other'}], {
        rows: nativeInk ? [{sha256: 'thin', status: 'ok', primary: {summary: {}}}] : [],
        frames: nativeInk ? [{...failure, id: 'thin', status: 'invalid'}] : [],
        failures: nativeInk ? [] : [failure],
      });
      assert.deepEqual([...plans.keys()], ['thin']);
      const shots = plans.get('thin');
      assert.deepEqual(shots.map(s => s.view), ['iso','front','right','top']);
      assert.ok(shots.every(s => s.size[0] === 2048 && s.reasons.includes('全局前景少于 4096 像素')));
      return true;
    });
  }
  assert.deepEqual(hdPlan({}, [{error: '打开失败'}]), []);
});

test('IPT 多尺度差异分组覆盖全部区块，局部放大不重复计入重叠区', () => {
  const frame = {view: 'front', evidence: {regions: [0,3,25,31,4095]}};
  const shots = localPlan(frame, {evidence: {regions: [0]}});
  assert.deepEqual(shots.map(s => s.zoom), [8,4,16]);
  assert.deepEqual(shots.map(s => s.regions), [3,2,1]);
  assert.equal(shots[2].x, 1-1/128);
  assert.equal(shots[2].y, 1-1/128);
});

test('IPT 局部窗口按右向和负上向移心，允许模型越出边界，拒绝旧全图或错误比例', () => {
  const bbox = {min: [-5,-5,-5], max: [5,5,5]};
  const shot = {...views[1], axis: 'front', view: 'front-roi1', x: .75, y: .25, zoom: 8, size: [1024,1024]};
  const center = [2.8,2.8,0];
  const unit = 11.2/8/1024;
  const actual = {width: 1.4, height: 1.4, perspective: false, target: center, eye: [2.8,2.8,20], up: shot.up};
  const frame = {...shot, center, unit, actual};
  const png = new PNG({width: 1024, height: 1024});
  png.data.fill(255);
  const bytes = PNG.sync.write(png);
  assert.equal(validateFrame(frame, bbox, bytes, shot), 1024*1024);
  png.data.fill(Buffer.from([31, 41, 59, 255]));
  assert.throws(() => validateFrame(frame, bbox, PNG.sync.write(png), shot), /没有前景/);
  png.data.fill(Buffer.from([35, 45, 61, 255]));
  assert.equal(validateFrame(frame, bbox, PNG.sync.write(png), shot), 1024*1024);
  for (const change of [{center: [0,0,0]}, {center: [2.8,-2.8,0]}, {unit: unit*8}, {size: [512,512]}])
    assert.throws(() => validateFrame({...frame,...change}, bbox, bytes, shot));
});

test('轮廓只在分区角落时，16 倍抽查仍包含真实细节', () => {
  const img = new PNG({width: 2048, height: 2048});
  img.data.fill(0);
  for (let y = 1; y <= 40; y++) for (let x = 1; x <= 40; x++)
    if ((x+y)%2) img.data[(y*2048+x)*4+3] = 255;
  const [shot] = localPlan({view: 'top'}, {}, img, img);
  assert.equal(shot.zoom, 16);
  assert.ok(shot.x*2048 < 100 && shot.y*2048 < 100);
});

test('IAM 和 IPN 与 IPT 共用 Inventor 毫米制 Y-up 正交采集规则', () => {
  for (const extension of ['iam', 'ipn']) {
    const rule = formatRule('model.' + extension.toUpperCase());
    assert.equal(rule.primary, ENGINES.INVENTOR);
    assert.deepEqual(rule, {...formatRule('part.ipt'), extension});
  }
});

test('Inventor 回放拒绝哈希失配、空网格和截断的二进制 STL', () => {
  const bytes = Buffer.alloc(134);
  bytes.writeUInt32LE(1, 80);
  const hash = sha256Bytes(bytes);
  verifyInventorMesh(bytes, hash);
  bytes[96] = 1;
  assert.throws(() => verifyInventorMesh(bytes, hash), /哈希/);
  for (const broken of [Buffer.alloc(84), bytes.subarray(0, 133)])
    assert.throws(() => verifyInventorMesh(broken, sha256Bytes(broken)), /三角面/);
});

test('装配回放页面关闭后，下一件使用新页面，原失败仍保留', async () => {
  const {replayBatch} = await import('./replay.mjs');
  let sessions = 0;
  const rows = await replayBatch([{file:'tower.iam', sha256:'1'.repeat(64)}, {file:'next.ipt', sha256:'2'.repeat(64)}], {
    outDir: 'target/replay-recovery-' + crypto.randomUUID(),
    openSession: async () => {
      const id = ++sessions;
      return {page: {id}, close: async () => {}};
    },
    replayItem: async (page, item) => {
      if (page.id === 1) throw new Error('page.evaluate: Target page, context or browser has been closed');
      return {primary: {summary: {triangleCount: 27}}};
    },
  });
  assert.match(rows[0].error, /Target page/);
  assert.equal(rows[1].status, 'ok');
  assert.equal(rows[1].primary.summary.triangleCount, 27);
});

test('Inventor 暗色半透明面在比较和局部取景中都保留前景，空白仍拒绝', async () => {
  const {compareModelImages} = await import('./compare.mjs');
  const image = new PNG({width: 2048, height: 2048});
  const viewer = new PNG({width: 2048, height: 2048});
  const engine = ENGINES.INVENTOR;
  image.data.fill(Buffer.from([30, 41, 59, 255]));
  assert.throws(() => compareModelImages(image, viewer, {engine}), /前景像素过少/);
  for (let y = 800; y < 864; y++) for (let x = 800; x < 864; x++) {
    const i = (y * 2048 + x) * 4;
    const rgba = x < 832 ? [46, 52, 62, 255] : [35, 45, 61, 255];
    image.data.set(rgba, i);
    viewer.data.set(rgba, i);
  }
  const result = compareModelImages(image, viewer, {engine});
  assert.equal(result.metrics.nativeInk, 4096);
  assert.equal(result.metrics.iou, 100);
  const shots = localPlan({view:'front', evidence:{regions:[25 * 64 + 25]}}, {}, image, viewer);
  assert.ok(shots.some(s => !s.allowEmpty && s.nativeInk === 4096));
  viewer.data.fill(0);
  assert.ok(compareModelImages(image, viewer, {engine}).findings.missing);
});

test('IPT 局部取景在保留差异区的同时带入最近原生轮廓，孤立多画有独立证据', () => {
  const image = new PNG({width: 2048, height: 2048});
  const viewer = new PNG({width: 2048, height: 2048});
  for (let y = 800; y < 880; y++) for (let x = 800; x < 880; x++)
    image.data[(y * 2048 + x) * 4 + 3] = 255;
  for (let y = 800; y < 832; y++) for (let x = 1088; x < 1120; x++)
    viewer.data[(y * 2048 + x) * 4 + 3] = 255;
  viewer.data[(12 * 2048 + 12) * 4 + 3] = 255;
  const shots = localPlan({view: 'iso', evidence: {regions: [25*64+34, 0]}}, {}, image, viewer);
  const [near, far] = shots;
  const half = 1024 / near.zoom;
  assert.ok(near.x * 2048 - half < 870 && near.x * 2048 + half >= 1120);
  assert.equal(near.allowEmpty, false);
  assert.equal(far.allowEmpty, true);
  assert.equal(far.nativeInk, 0);
  assert.ok(far.viewerInk > 0);
  assert.ok(shots.some(s => !s.allowEmpty && s.nativeInk > 0));
});

test('IPT 无原生前景且查看器有孤立几何时同步安排原生轮廓复核', () => {
  const image = new PNG({width:2048,height:2048});
  const viewer = new PNG({width:2048,height:2048});
  for(let k=0;k<100;k++){
    image.data[((1800+k)*2048+1900)*4+3]=255;
    viewer.data[((10+k)*2048+32)*4+3]=255;
  }
  const shots=localPlan({view:'right',evidence:{regions:[1]}}, {}, image, viewer);
  assert.equal(shots.length, 2);
  assert.ok(shots[0].allowEmpty && shots[0].viewerInk > 0);
  assert.ok(shots[1].x > .9 && shots[1].y > .85 && !shots[1].allowEmpty);
});

test('每次新开文档的第一次原生导出可能空白或缺件，正式视图必须完整并保留实际异常', () => {
  const file = fileURLToPath(new URL('./inventor/BitmapCapture.cs', import.meta.url));
  const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path $env:BITMAP_SOURCE
    foreach ($cold in 0,16519) {
      $capture = [BitmapCapture]::new()
      $frames = @{}
      $render = [Action[string]]{ param($path)
        $frames[$path] = if ($frames.Count -eq 0) { $cold } else { 37279 }
      }
      $capture.Save('right-roi1.png', $render)
      $capture.Save('iso.png', $render)
      if ($frames['right-roi1.png'] -ne 37279 -or $frames['iso.png'] -ne 37279) {
        throw "首张正式视图仍不完整 $($frames['right-roi1.png'])"
      }
      if ($frames.Count -ne 3 -or $frames['right-roi1.png.initial.png'] -ne $cold) {
        throw '首帧证据或导出次数异常'
      }
    }
    $failed = [BitmapCapture]::new()
    try { $failed.Save('front.png', [Action[string]]{ throw '原生导出失败' }); throw '吞掉采集错误' }
    catch { if ($_.Exception.ToString() -notmatch '原生导出失败') { throw } }
    $frames = @{}
    $failed.Save('top.png', $render)
    if ($frames['top.png'] -ne 37279 -or $frames.Count -ne 2) { throw '首次失败后未重新准备视图' }
    Write-Output 'frames verified'
  `], {encoding:'utf8', env:{...process.env, BITMAP_SOURCE:file}});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'frames verified');
});

test('Inventor 请求文件共享冲突时先等待再接收一次，持续占用仍须报错', () => {
  const file = fileURLToPath(new URL('./inventor/CaptureInbox.cs', import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), 'swz-inbox-'));
  const result = spawnSync('pwsh', ['-NoProfile', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -Path $env:INBOX_SOURCE
    . (Join-Path (Split-Path $env:INBOX_SOURCE) 'guard.ps1')
    $reader = [CaptureInbox]::new()
    $dir = $env:INBOX_DIR
    $request = Join-Path $dir 'request'
    foreach ($share in 'None','Read') {
      $batch = (New-Item -ItemType Directory -Path "$dir/inventor-$share").FullName
      [IO.File]::WriteAllText("$batch/job.json", '{}')
      [IO.File]::WriteAllText($request, $batch)
      $lock = [IO.File]::Open($request, 'Open', 'Read', $share)
      try {
        foreach ($i in 1..4) {
          if ($reader.Accept($dir, $dir) -or !(Test-Path $request)) { throw '提前接收' }
        }
      } finally { $lock.Dispose() }
      if ($reader.Accept($dir, $dir) -ne $batch -or $reader.Accept($dir, $dir) -or
          [IO.File]::ReadAllText("$batch/accepted.txt") -ne $batch) { throw '未准确接收一次' }
    }
    [IO.File]::WriteAllText($request, $dir)
    $lock = [IO.File]::Open($request, 'Open', 'Read', 'None')
    try {
      foreach ($i in 1..4) { [void]$reader.Accept($dir, $dir) }
      try { $reader.Accept($dir, $dir); throw '吞掉了持续共享冲突' }
      catch [IO.IOException] { if (($_.Exception.HResult -band 65535) -ne 32) { throw } }
    } finally { $lock.Dispose() }
    try { $reader.Accept($dir, $dir); throw '未拒绝非法批次' }
    catch [InvalidOperationException] { if ($_.Exception.Message -ne '批次目录无效') { throw } }
    if (Test-CaptureRotation $dir $false) { throw '正常排队时意外轮换' }
    try { Test-CaptureRotation $dir $true; throw '丢弃了未处理请求' }
    catch { if ($_.Exception.Message -ne '还有待处理的采集请求') { throw } }
    [IO.File]::WriteAllText("$dir/error.txt", '接收失败')
    if (!(Test-CaptureRotation $dir $false) -or $reader.Accept($dir, $dir) -or
        !(Test-Path $request)) { throw '错误会话未隔离' }
    Write-Output 'verified'
  `], {encoding:'utf8', env:{...process.env, INBOX_SOURCE:file, INBOX_DIR:dir}});
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'verified');
});

test('采集宿主长时间无进度会被隔离，复用前校验进程及原生回执', () => {
  const file = fileURLToPath(new URL('./inventor/guard.ps1', import.meta.url));
  const result = spawnSync('pwsh', ['-NoProfile','-Command', `
    $ErrorActionPreference='Stop'
    . $env:GUARD_SCRIPT
    $owner=@{id=101;started=781}
    $hostInfo=@{processId=101;build=334;edition='kProductEditionInventorRO'}
    $p=@{Id=101;Path='InvRO.exe';Started=781;Responding=$false}
    Get-CaptureDecision $p $owner $hostInfo 'InvRO.exe' 15
    Get-CaptureDecision $p $owner $hostInfo 'InvRO.exe' 200
    $p.Responding=$true
    Get-CaptureDecision $p $owner $hostInfo 'InvRO.exe' 200
    $p.Responding=$false
    foreach($key in 'Started','Path','Id'){
      $q=$p.Clone();$q[$key]=0
      Get-CaptureDecision $q $owner $hostInfo 'InvRO.exe' 200
    }
    $hostInfo.processId=102
    Get-CaptureDecision $p $owner $hostInfo 'InvRO.exe' 200
  `], {encoding:'utf8',env:{...process.env,GUARD_SCRIPT:file}});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(result.stdout.trim().split(/\r?\n/),['wait','stalled','wait','foreign','foreign','foreign','foreign']);
});

test('高清已确认只有查看器多画时，局部背景不能被判成通过或丢失证据', async () => {
  const {compareModelImages} = await import('./compare.mjs');
  const ref = new PNG({width: 1024, height: 1024});
  const extra = new PNG({width: 1024, height: 1024});
  for(let i=0;i<1024;i++) extra.data[4*i+3]=255;
  assert.throws(() => compareModelImages(ref, extra), /前景像素过少/);
  assert.throws(() => compareModelImages(ref, ref, {isolatedExtra:true}), /前景像素过少/);
  assert.throws(() => compareModelImages(ref, ref, {isolatedExtra:true, planarEdgeOn:true}), /前景像素过少/);
  const result=compareModelImages(ref, extra, {isolatedExtra:true});
  assert.equal(result.passed,false);
  assert.equal(result.metrics.iou,0);
  assert.ok(result.findings.extra);
  assert.equal(result.findings.silhouetteCoverage,undefined);
});
