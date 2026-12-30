# IPT 视觉回归

主基准使用 Autodesk Inventor 2027.2 Build 334 只读模式。Windows 默认安装路径下需要 InvRO.exe 与 Autodesk.Inventor.Interop.dll，另需 PowerShell 7.4 或更新版本、.NET 10 桌面运行库及项目 Node 环境。首次运行前关闭其他 Inventor 会话。启动器在非输入桌面创建隐藏的只读宿主，插件检查桌面状态并在导图前核对应用仍然隐藏。IPT、IAM、IPN 均保留原生视图用于渲染，仍需登录 Windows 桌面会话。首次授权需在单独的可见会话完成。运行采集即会将本地编译的 SWZ IPT Capture 临时放入当前用户的 Autodesk ApplicationPlugins 目录，需已获用户授权。首次加载若被阻止，确认插件来源后在 Inventor 加载项管理器中允许该插件加载并自动加载。启动器不更改系统安全策略。

在仓库根目录执行以下命令。清单固定了两份 tests/fixtures 零件及两份本机 sample/ipt/net100_2 零件的路径和 SHA-256，后两份样本须另行备齐。

```powershell
$manifest = 'tools/model-visual/inventor/manifest.json'
npm run visual:ipt -- --manifest $manifest
```

## 三级自动采集

每次运行在 `target/model-replay/ipt-<随机编号>/` 新建独立批次。打开 index.html 查看图像、差异图及局部框。adaptive-report.json 汇总各级状态。只有所有计划内的视角都通过或经过正式复核时退出码才为 0。未通过时区分 pending、invalid、missing 和采集报错。原有 512 基准库不会被高分辨率或局部图覆盖。

1. global 全部零件先做 512 × 512 四视角正交比对。
2. hd 对三角面数 ≥ 20000、存在解析告警、任一视角前景小于 4096 像素、IoU < 90% 或有待复核差异的零件，保持完整视野并重绘 2048 × 2048 四视角。阈值仅控制升级，不改变审计标准。
3. local 将全局与高清审计的 32 像素差异块映射到同一归一化坐标系，按相邻块的覆盖半径选择 4、8、16 倍视野放大。无差异块时，在 8 × 8 网格中选择前景掩码偏差最多的区域，若不足 32 像素则选择轮廓最密集区。抽查锚定实际偏差或轮廓像素。每个窗口由两端独立渲染 1024 × 1024，未对原 PNG 二次缩放。

每级的 plan.json 记录原件和取景计划，library/primary 下保存原生 PNG 和相机回读，viewer/primary 保存回放图，results.jsonl 和 model-report.json 记录投影、哈希与比对。局部中心由完整包围盒中心沿 right 和负 up 平移，比例为完整视野宽度除以放大倍数和 1024。局部图允许零件跨越画面边界。局部审计不自动豁免全局或高清疑点。

## 单独复跑全局层

```powershell
$manifest = 'tools/model-visual/inventor/manifest.json'
npm run collect:models -- --manifest $manifest --force
npm run replay:models -- --manifest $manifest --out target/model-replay/ipt-334
npm run audit:models -- --manifest $manifest --replay target/model-replay/ipt-334
```

默认回放使用 Chrome，可通过 SWZ_CHROME_EXE 指定本机 Chromium 系浏览器。省略 `--force` 会复用通过验证的基准。采集时加 `--inventor-batch <批次目录>` 可校验并导入本机已有的可信原始批次，需保留原件和批次回执中的绝对路径。

插件使用精确包围盒中心和毫米单位，按 Y-up 语义生成 iso、front、right、top 四个正交视图。应用相机、更新视图并回读后，用 Camera.SaveAsBitmap 输出 512 × 512 无损 PNG。查看器回放使用每张基准的朝向、中心和毫米/像素比例。两端均不使用 Computer Use。

- `target/model-capture-staging/primary/inventor-*` 保留批次任务、宿主回执、插件与逐视角结果。失败时先核对 results.json、error.txt 和对应零件目录中的记录。超时不会强制终止宿主。
- `target/model-library/primary/<sha256>` 保存通过校验的基准和相机记录。采集失败时先处理错误，避免使用之前的缓存继续验收。
- `target/model-replay/ipt-334/model-report.json` 记录审计结论。查看器警告横幅在抓图时隐藏，解析警告仍阻止自动通过。Inventor 只提供着色图，未提供独立的无光照本征色对照。
- 外部采集和比图仅用于离线复核，不纳入提交钩子。

## IAM 与 IPN

同一条 `npm run visual:ipt -- --manifest <清单>` 命令也接受混合清单。装配、演示与零件应保留引用目录关系。每个清单项的哈希对应原件，缺失引用按视角记为失败。IPN 采集文件打开时的活动场景，旧版场景接口不可用时读取原生爆炸视图的可见性与零件变换，保留接口异常记录。一个 IPN 计一个模型，不逐帧采集动画。

基准来自 InvRO.exe 的原件相机。IAM 和 IPN 的浏览器回放使用插件另行输出的毫米制场景三角网格 `scene.stl`，回放前校验 SHA-256 和三角面记录长度。此路径无法验证浏览器独立解析 IAM、IPN 原件或还原材质的能力。回放附带告警，触发高清及局部复核，整批保持未通过。每级目录中的 `plan.json`、`library`、`results.jsonl` 和 `model-report.json` 分别保存取景计划、基准、回放结果和差异。统计已采集原件时应与视觉验收通过数量分开。

## 复用只读采集进程

一次 `npm run visual:ipt` 默认在全局、高清和局部阶段之间保留专用 InvRO 进程。每件原件拍完仍关闭文档，每个阶段重新验证宿主、视图和哈希。最后一个阶段完成后退出宿主并把插件归档到首次采集的暂存目录。可通过各阶段的 `host.json` 中的 `processId` 核对实际复用情况。

多批队列可以把 `SWZ_INVENTOR_SESSION` 设为专用空目录的绝对路径。队列负责在结束时调用 `run.ps1 -EndSession`，中间各次调用不会退出宿主。每个会话只允许一个采集任务执行。任务超时或发生错误时保留原始记录，遇到其他 Inventor 进程不会接管。以下示例在专用 PowerShell 进程中运行，清单路径由队列提供。

```powershell
$env:SWZ_INVENTOR_SESSION = (New-Item -ItemType Directory -Path "target/session-$([guid]::NewGuid())").FullName
try {
    foreach ($manifest in $manifests) {
        npm run visual:ipt -- --manifest $manifest
        if ($LASTEXITCODE) { Write-Warning "未通过，请检查批次报告 $manifest" }
    }
} finally {
    & tools/model-visual/inventor/run.ps1 -EndSession
    $env:SWZ_INVENTOR_SESSION = $null
}
```

独立验证使用 `pwsh -NoProfile -File tools/model-visual/inventor/session-test.ps1`。它分别提交两次四视角任务，检查同一进程的回执、图片和相机数据，并验证退出及归档。该命令需要独占本机只读宿主，不加入提交钩子。
