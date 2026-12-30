# 只处理本批次已由插件确认的专用只读宿主。
function Get-CaptureDecision($ProcessInfo, $Owner, $Receipt, [string]$Executable, [double]$IdleSeconds) {
    if (!$Owner -or !$Receipt -or $ProcessInfo.Path -ne $Executable -or
        $ProcessInfo.Id -ne $Owner.id -or $ProcessInfo.Started -ne $Owner.started -or
        $Receipt.processId -ne $Owner.id -or $Receipt.build -ne 334 -or
        $Receipt.edition -ne 'kProductEditionInventorRO') { return 'foreign' }
    if ($IdleSeconds -ge 180 -and !$ProcessInfo.Responding) { return 'stalled' }
    return 'wait'
}

# 锁内决定是否在批次间轮换。接收失败的请求与会话错误一同归档，正常排队的请求不能丢弃。
function Test-CaptureRotation([string]$Session, [bool]$Requested) {
    $failed = Test-Path -LiteralPath "$Session\error.txt"
    if (!$Requested -and !$failed) { return $false }
    if (!$failed -and (Test-Path -LiteralPath "$Session\request")) { throw '还有待处理的采集请求' }
    return $true
}
