# 只处理本批次已由插件确认的专用只读宿主。
function Get-CaptureDecision($ProcessInfo, $Owner, $Receipt, [string]$Executable, [double]$IdleSeconds) {
    if (!$Owner -or !$Receipt -or $ProcessInfo.Path -ne $Executable -or
        $ProcessInfo.Id -ne $Owner.id -or $ProcessInfo.Started -ne $Owner.started -or
        $Receipt.processId -ne $Owner.id -or $Receipt.build -ne 334 -or
        $Receipt.edition -ne 'kProductEditionInventorRO') { return 'foreign' }
    if ($IdleSeconds -ge 180 -and !$ProcessInfo.Responding) { return 'stalled' }
    return 'wait'
}
