#requires -Version 7.4
# 独立离线验证。使用真实只读宿主，不加入 pre-commit。
$ErrorActionPreference='Stop'
$base=Join-Path $PSScriptRoot '../../../target/model-capture-staging'
$session=(New-Item -ItemType Directory -Path "$base/session-test-$([guid]::NewGuid())").FullName
$previous=$env:SWZ_INVENTOR_SESSION
$env:SWZ_INVENTOR_SESSION=$session
$sample=(Resolve-Path "$PSScriptRoot/../../../tests/fixtures/springs.ipt").Path
# 设计笔记图标会伸出盒体轮廓，令正、右、顶三个方向的投影越界。
$noted=(Resolve-Path "$PSScriptRoot/../../../tests/fixtures/noted-enclosure.ipt").Path
# 轮子保存了环境光背景照片，四视角都必须保持指定的纯色背景。
$wheel=(Resolve-Path "$PSScriptRoot/../../../tests/fixtures/environment-wheel.ipt").Path
$ownerId=$null
try {
    foreach ($i in 1,2) {
        $batch="$session/inventor-$i"
        node "$PSScriptRoot/capture.mjs" prepare $batch $sample $noted $wheel
        if ($LASTEXITCODE) { throw '生成任务失败' }
        $watch=[Diagnostics.Stopwatch]::StartNew()
        # 复现正式队列的子进程管道。宿主常驻时，启动器也必须及时交还控制权。
        node -e "require('node:child_process').execFileSync('pwsh', ['-NoProfile','-File',process.argv[1],'-Batch',process.argv[2]], {stdio:['ignore','inherit','pipe'],timeout:120000})" "$PSScriptRoot/run.ps1" $batch
        if ($LASTEXITCODE) { throw '采集启动器未正常返回' }
        $watch.Stop()
        $receipt=Get-Content -Raw "$batch/host.json" | ConvertFrom-Json
        Write-Output "Job $i PID $($receipt.processId) $($watch.Elapsed.TotalSeconds) s"
        if (!$receipt.processId -or ($i -eq 2 -and ($ownerId -ne $receipt.processId -or !(Test-Path "$batch/accepted.txt")))) {
            throw '宿主未复用'
        }
        if ($receipt.inputDesktop -ne $false -or $receipt.visible -ne $false -or
            (Get-Process -Id $receipt.processId).MainWindowHandle -ne 0) {
            throw '采集宿主未隐藏或位于交互桌面'
        }
        $ownerId=$receipt.processId
        node "$PSScriptRoot/capture.mjs" check $batch | Out-Null
        if ($LASTEXITCODE -or (Get-Content -Raw "$batch/results.json" | ConvertFrom-Json).Count -ne 12) { throw "四视角验证失败 $batch" }
    }
} finally {
    try { & "$PSScriptRoot/run.ps1" -EndSession }
    finally { $env:SWZ_INVENTOR_SESSION=$previous }
}
if ((Get-Process -Id $ownerId -ErrorAction SilentlyContinue) -or !(Test-Path "$session/inventor-1/plugin/SwzCapture.dll")) {
    throw '宿主退出或插件归档失败'
}
Write-Output "Verified $session"
