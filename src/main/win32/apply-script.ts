// Windows PowerShell 5.1 由驱动写 UTF-8 BOM 后执行。
export const APPLY_PS1 = String.raw`param([Parameter(Mandatory = $true)][string]$ConfigPath)
$ErrorActionPreference = 'Stop'

function Remove-Temporary([string]$Path) {
    Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
}

function Get-AppProcesses {
    foreach ($item in Get-Process) {
        try { $path = $item.Path } catch { continue }
        if ($path -and $path.StartsWith($appPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            $item
        }
    }
}

function Wait-AppExit([int]$TimeoutMs, [int]$Parent = 0) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $parentRunning = $Parent -gt 0 -and $null -ne (Get-Process -Id $Parent -ErrorAction SilentlyContinue)
        if (-not $parentRunning -and @(Get-AppProcesses).Count -eq 0) { return $true }
        $remaining = $TimeoutMs - $clock.ElapsedMilliseconds
        if ($remaining -le 0) { return $false }
        Start-Sleep -Milliseconds ([Math]::Min(250, $remaining))
    } while ($true)
}

function Move-WithRetry([string]$Source, [string]$Destination) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            if (-not (Test-Path -LiteralPath $Destination)) {
                Move-Item -LiteralPath $Source -Destination $Destination
                return $true
            }
        } catch {
            # 文件锁（包括杀毒扫描）可能很快释放。
        }
        if ($clock.ElapsedMilliseconds -ge $cfg.swapRetryTimeoutMs) { return $false }
        Start-Sleep -Milliseconds 300
    } while ($clock.ElapsedMilliseconds -lt $cfg.swapRetryTimeoutMs)
    return $false
}

function Write-UpdateResult([bool]$Succeeded, $Code) {
    $result = [ordered]@{
        from = $cfg.fromVersion
        to = $cfg.toVersion
        ok = $Succeeded
        code = $Code
        at = [DateTime]::UtcNow.ToString('o', [Globalization.CultureInfo]::InvariantCulture)
    }
    $temporary = $cfg.resultFile + '.tmp'
    $json = ConvertTo-Json -InputObject $result -Compress
    try {
        [IO.File]::WriteAllText($temporary, $json, (New-Object Text.UTF8Encoding $false))
        Move-Item -LiteralPath $temporary -Destination $cfg.resultFile -Force
    } finally {
        Remove-Temporary $temporary
    }
}

function Finish-Failure([string]$Code, [bool]$CanStartOld = $true) {
    Remove-Item -LiteralPath Env:TOKENDOCK_UPDATE_VERIFY_TOKEN -ErrorAction SilentlyContinue
    Remove-Temporary $cfg.readyFile
    Remove-Temporary $cfg.workDir
    try {
        # 旧版启动时就会读取结果，先落盘再启动。
        Write-UpdateResult $false $Code
    } finally {
        if ($CanStartOld) { Start-Process -FilePath $exe -WorkingDirectory $cfg.appDir }
    }
}

function Finish-Rollback([string]$RecoveredCode, [bool]$Restored) {
    if ($Restored) {
        Finish-Failure $RecoveredCode
        return
    }
    try {
        [IO.File]::WriteAllText([IO.Path]::Combine($cfg.backupDir, '.tokendock-keep'), '')
    } catch {
        # 标记写不进去时也要报告回滚失败。
    }
    Finish-Failure 'rollback-failed' $false
}

function Wait-NewAppReady($Child) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.ElapsedMilliseconds -lt $cfg.launchReadyTimeoutMs) {
        if ($Child.HasExited) { return $false }
        if (Test-Path -LiteralPath $cfg.readyFile -PathType Leaf) {
            try {
                $ready = Get-Content -LiteralPath $cfg.readyFile -Raw -Encoding UTF8 | ConvertFrom-Json
                if ($ready.token -ceq $cfg.readyToken) {
                    return (-not $Child.WaitForExit([int]$cfg.stableGraceMs))
                }
            } catch {
                # 还未读到可用的就绪标记。
            }
        }
        Start-Sleep -Milliseconds 250
    }
    return $false
}

try {
    try {
        $text = Get-Content -LiteralPath $ConfigPath -Raw -Encoding UTF8
        if (-not $text.TrimStart().StartsWith('{')) { return }
        $cfg = ConvertFrom-Json -InputObject $text
        if ($cfg -isnot [pscustomobject]) { return }
        foreach ($name in @('appDir', 'stagingDir', 'workDir', 'backupDir', 'exeName', 'readyToken',
                            'readyFile', 'resultFile', 'acceptedFile', 'fromVersion', 'toVersion')) {
            $value = $cfg.$name
            if ($value -isnot [string] -or [string]::IsNullOrWhiteSpace($value)) { return }
        }
        foreach ($name in @('parentPid', 'waitExitTimeoutMs', 'swapRetryTimeoutMs', 'launchReadyTimeoutMs', 'stableGraceMs')) {
            $value = $cfg.$name
            if (($value -isnot [int] -and $value -isnot [long]) -or $value -lt 0 -or $value -gt [int]::MaxValue) { return }
        }
        if ($cfg.parentPid -eq 0) { return }

        $temporary = $cfg.acceptedFile + '.tmp'
        [IO.File]::WriteAllText($temporary, $cfg.readyToken, (New-Object Text.UTF8Encoding $false))
        [IO.File]::Move($temporary, $cfg.acceptedFile)
    } catch {
        # 由仍在运行的旧版报告接手超时。
        return
    }

    $appPrefix = [IO.Path]::GetFullPath($cfg.appDir).TrimEnd([char]'\') + '\'
    $exe = [IO.Path]::Combine($cfg.appDir, $cfg.exeName)
    $appExited = Wait-AppExit $cfg.waitExitTimeoutMs $cfg.parentPid
    if ($appExited) { Start-Sleep -Milliseconds 300 }
    # 主进程等接手确认超时时会删除配置，撤回这次更新。
    if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { return }
    if (-not $appExited) {
        Finish-Failure 'swap-failed'
        return
    }

    if (-not (Move-WithRetry $cfg.appDir $cfg.backupDir)) {
        Finish-Failure 'swap-failed'
        return
    }
    if (-not (Move-WithRetry $cfg.stagingDir $cfg.appDir)) {
        $restored = Move-WithRetry $cfg.backupDir $cfg.appDir
        Finish-Rollback 'swap-failed' $restored
        return
    }

    $env:TOKENDOCK_UPDATE_VERIFY_TOKEN = $cfg.readyToken
    $child = $null
    $ready = $false
    try {
        $child = Start-Process -FilePath $exe -WorkingDirectory $cfg.appDir -PassThru
        $ready = Wait-NewAppReady $child
    } catch {
        # 新版没能启动，走回滚。
    }
    if ($ready) {
        Remove-Temporary $cfg.readyFile
        try {
            [IO.File]::WriteAllText([IO.Path]::Combine($cfg.backupDir, '.tokendock-done'), '')
        } catch {
            # 标记写不进去时仍尝试删除备份。
        }
        Remove-Temporary $cfg.backupDir
        Remove-Temporary $cfg.workDir
        Write-UpdateResult $true $null
        return
    }

    if ($child -and -not $child.HasExited) { Stop-Process -InputObject $child -Force -ErrorAction SilentlyContinue }
    Get-AppProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
    $null = Wait-AppExit $cfg.waitExitTimeoutMs
    $failed = [IO.Path]::Combine($cfg.workDir, 'failed')
    $restored = $false
    if (-not (Test-Path -LiteralPath $cfg.appDir) -or (Move-WithRetry $cfg.appDir $failed)) {
        Remove-Temporary $failed
        $restored = Move-WithRetry $cfg.backupDir $cfg.appDir
    }
    Finish-Rollback 'launch-failed' $restored
} finally {
    Remove-Temporary $PSScriptRoot
}
`;
