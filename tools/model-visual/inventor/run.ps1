#requires -Version 7.4
param(
    [Parameter(Mandatory,ParameterSetName='Capture')][string]$Batch,
    [Parameter(Mandatory,ParameterSetName='End')][switch]$EndSession
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\guard.ps1"
$exe = "$env:ProgramFiles\Autodesk\Inventor 2027\Bin\InvRO.exe"
$plugins = "$env:APPDATA\Autodesk\ApplicationPlugins"
$deploy = Join-Path $plugins 'SwzCapture334'
$session = $env:SWZ_INVENTOR_SESSION
if (!$EndSession) {
    $Batch = (Resolve-Path -LiteralPath $Batch).Path
    $job = Get-Content -Raw -LiteralPath "$Batch\job.json" | ConvertFrom-Json
    if ((Get-Item -LiteralPath $exe).VersionInfo.FileVersionRaw -ne [version]'31.20.33400.0') {
        throw '要求 Inventor 2027.2 Build 334'
    }
    foreach ($name in 'plugin','done.json','error.txt','host.json','accepted.txt','progress.jsonl') {
        if (Test-Path -LiteralPath "$Batch\$name") { throw "请使用新批次目录，已存在 $name" }
    }
} elseif (!$session) { throw '没有指定专用采集会话' }

function Save-CapturePlugin([string]$Origin) {
    if ((Resolve-Path -LiteralPath $deploy).Path -ne (Join-Path $plugins 'SwzCapture334')) {
        throw '插件目录异常，停止归档。'
    }
    if ((Get-FileHash -LiteralPath "$deploy\SwzCapture.dll").Hash -ne
        (Get-FileHash -LiteralPath "$Origin\build\SwzCapture.dll").Hash) { throw '已部署插件与本会话不符' }
    Move-Item -LiteralPath $deploy -Destination "$Origin\plugin"
}

$lock = $null
$proc = $null
$installed = $false
try {
    if ($session) {
        $session = (Resolve-Path -LiteralPath $session).Path
        $queueWait = [Diagnostics.Stopwatch]::StartNew()
        while (!$lock) {
            try {
                $lock = [IO.File]::Open("$session\lock", 'OpenOrCreate', 'ReadWrite', 'None')
            } catch [IO.IOException] {
                if (($_.Exception.HResult -band 65535) -ne 32 -or $queueWait.Elapsed.TotalMinutes -ge 45) { throw }
                Start-Sleep -Milliseconds 800
            }
        }
        $state = "$session\owner.json"
        if (Test-Path -LiteralPath $state) {
            $owner = Get-Content -Raw -LiteralPath $state | ConvertFrom-Json
            $proc = Get-Process -Id $owner.id -ErrorAction SilentlyContinue
            if ($proc -and ($proc.Path -ne $exe -or $proc.StartTime.ToUniversalTime().Ticks -ne $owner.started)) {
                throw '进程身份变化，拒绝接管'
            }
            # 仅在批次间轮换长驻宿主，插件会等所有文档关闭后再退出。
            $rotate = $proc -and (!$owner.isolated -or ((Get-Date) - $proc.StartTime).TotalMinutes -ge 60)
            if ($proc -and ($EndSession -or $rotate)) {
                if (Test-Path "$session\request") { throw '还有待处理的采集请求' }
                [IO.File]::WriteAllText("$session\stop", 'stop')
                if (!$proc.WaitForExit(30000)) { throw '只读宿主仍在工作或存在打开的文档，未强制退出' }
            }
            if (!$proc -or $EndSession -or $rotate) {
                Save-CapturePlugin $owner.first
                Move-Item -LiteralPath $state -Destination "$($owner.first)\owner.json"
                foreach ($name in 'stop','request','error.txt') {
                    if (Test-Path "$session\$name") { Move-Item -LiteralPath "$session\$name" -Destination "$($owner.first)\session-$name" }
                }
                $proc = $null
            }
        }
        if ($EndSession) { return }
    }
    if (!$proc) {
        if (Get-Process -Name InvRO,Inventor -ErrorAction SilentlyContinue) {
            throw '请先关闭正在使用的 Inventor 会话，再启动独立只读采集。'
        }
        if (Get-ChildItem -LiteralPath $plugins -Recurse -Filter 'SwzCapture.addin' -ErrorAction SilentlyContinue) {
            throw '已有 SWZ IPT Capture 插件，请检查部署目录。'
        }
        & "$PSScriptRoot\build.ps1" -OutputDir "$Batch\build"
        New-Item -ItemType Directory -Path $deploy | Out-Null
        foreach ($name in 'SwzCapture.dll','SwzCapture.addin') {
            Copy-Item -LiteralPath "$Batch\build\$name" -Destination $deploy
        }
        $installed = $true
        if (!('CaptureDesktop' -as [type])) { Add-Type -Path "$PSScriptRoot\CaptureDesktop.cs" }
        $previousRoot = $env:SWZ_INVENTOR_CAPTURE
        try {
            $env:SWZ_INVENTOR_CAPTURE = $Batch
            $proc = [CaptureDesktop]::Start($exe)
        } finally {
            $env:SWZ_INVENTOR_CAPTURE = $previousRoot
        }
        if ($session) {
            $owner = @{id=$proc.Id; started=$proc.StartTime.ToUniversalTime().Ticks; first=$Batch; isolated=$true}
            $owner |
                ConvertTo-Json | Set-Content -LiteralPath $state
        }
    } else {
        if ((Split-Path $Batch) -ne (Split-Path $owner.first) -or (Split-Path $Batch -Leaf) -notlike 'inventor-*') {
            throw '会话仅接受同一暂存目录的 Inventor 批次'
        }
        foreach ($name in 'request','stop','error.txt') {
            if (Test-Path "$session\$name") { throw "会话尚未就绪 $name" }
        }
        $tmp = "$session\$([guid]::NewGuid()).tmp"
        [IO.File]::WriteAllText($tmp, $Batch)
        [IO.File]::Move($tmp, "$session\request")
    }
    Write-Output "InvRO PID $($proc.Id) $Batch"
    $shotCount = 0
    foreach ($item in $job.items) { $shotCount += [Math]::Max(4, $item.shots.Count) }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path "$Batch\done.json") -and !(Test-Path "$Batch\error.txt")) {
        if ($proc.HasExited) { throw "InvRO 提前退出 $($proc.ExitCode)" }
        if ($session -and (Test-Path "$session\error.txt")) { throw (Get-Content -Raw "$session\error.txt") }
        if ($watch.Elapsed.TotalSeconds -gt 120 -and !(Test-Path "$Batch\activated.txt") -and !(Test-Path "$Batch\accepted.txt")) {
            throw '未加载 SWZ IPT Capture 或未接收任务，请核对插件状态。'
        }
        $idle = $watch.Elapsed.TotalSeconds
        if ($session -and $watch.Elapsed.TotalSeconds -ge 180 -and (Test-Path "$Batch\host.json")) {
            $last = Get-Item -LiteralPath "$Batch\progress.jsonl" -ErrorAction SilentlyContinue
            if ($last) { $idle = ([DateTime]::UtcNow - $last.LastWriteTimeUtc).TotalSeconds }
            if ($last -and $idle -ge 180) {
                $proc.Refresh()
                $info = @{Id=$proc.Id; Path=$proc.Path; Started=$proc.StartTime.ToUniversalTime().Ticks; Responding=$proc.Responding}
                $receipt = Get-Content -LiteralPath "$Batch\host.json" -Raw | ConvertFrom-Json
                if ($owner.isolated -and $receipt.window) {
                    if (!('CaptureDesktop' -as [type])) { Add-Type -Path "$PSScriptRoot\CaptureDesktop.cs" }
                    $info.Responding = ![CaptureDesktop]::IsHungAppWindow([IntPtr]$receipt.window)
                }
                $last.Refresh()
                $idle = ([DateTime]::UtcNow - $last.LastWriteTimeUtc).TotalSeconds
                $decision = Get-CaptureDecision $info $owner $receipt $exe $idle
                if ($decision -eq 'foreign') { throw '采集回执与专用宿主不符，拒绝接管' }
                if ($decision -eq 'stalled' -and !(Test-Path "$Batch\done.json")) {
                    $status = Get-Content -LiteralPath $last.FullName -Tail 1 | ConvertFrom-Json
                    if ($status.processId -ne $proc.Id -or $status.file -notin $job.items.file) { throw '插件进度与进程身份不符' }
                    $message = "只读宿主 $($proc.Id) 无响应且至少 180 秒无进度，$($status.file) $($status.operation) $($status.view)"
                    [IO.File]::WriteAllText("$Batch\stall.txt", $message)
                    $proc.Kill()
                    if (!$proc.WaitForExit(30000)) { throw "$message，未退出" }
                    # 下次申请锁后由启动流程归档失效会话，失败批次仍需重新采集。
                    throw $message
                }
            }
        }
        if ($idle -ge 180 -and $watch.Elapsed.TotalSeconds -gt (120 + 25 * $shotCount)) { throw "只读采集超时，请检查进程 $($proc.Id)" }
        Start-Sleep -Milliseconds 300
    }
    if (Test-Path "$Batch\error.txt") { throw (Get-Content -LiteralPath "$Batch\error.txt" -Raw) }
    $receipt = Get-Content -Raw "$Batch\host.json" | ConvertFrom-Json
    if ($receipt.inputDesktop -ne $false -or $receipt.visible -ne $false) { throw '未确认只读宿主在非输入桌面隐藏采集' }
    if ($receipt.processId -ne $proc.Id) { throw '只读宿主 PID 回执不符' }
    if (!$session -and !$proc.WaitForExit(30000)) { throw "只读采集宿主未退出 $($proc.Id)" }
} finally {
    if ($lock) { $lock.Dispose() }
    if ($installed -and (!$session -or !$proc)) { Save-CapturePlugin $Batch }
}
