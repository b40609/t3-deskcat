# T3 DeskCat — 固定獨立啟動腳本（經由桌面 explorer.exe 執行 Startup 捷徑）
#
# 用途：
#   無論從哪個 AI 代理或終端（含 T3 Code 內建終端）重開桌寵，一律透過現有桌面 explorer.exe
#   的 SWC_DESKTOP ShellExecute 啟動 Startup\T3 DeskCat.lnk，避免 HUD 與 :8765 繼承呼叫者的
#   Windows Job Object，確保 T3 Code 更新或關閉時桌寵不會跟著停。
#
# 規則：
#   - 已經在跑就不要重複開（避免觸發 T3DeskCatWebHudToggle 切換面板）。
#   - 絕不退回直接 Start-Process，絕不建立排程工作，絕不修改開機捷徑。
#   - 啟動後自動檢查 HUD 與 :port 不在呼叫者的 Job 裡，失敗明確說明並回傳非 0。
#   - 共用函式已拆至 scripts/lib/detached-launch.ps1（無頂層 param()），供 deskcat-hud.ps1 與 open-web-app.ps1 安全 dot-source。
param(
    [string]$ShortcutPath = "",
    [int]$Port = 0,
    [int]$TimeoutSec = 30,
    [switch]$Json
)

. (Join-Path $PSScriptRoot "lib\detached-launch.ps1")

function Invoke-DeskCatDetachedLaunch {
    param(
        [string]$ShortcutPath = "",
        [int]$Port = 0,
        [int]$TimeoutSec = 30,
        [switch]$Json,
        [scriptblock]$JobChecker = $null
    )
    $resolvedPort = Get-DeskCatConfiguredPort -OverridePort $Port
    $resolvedShortcut = Get-DeskCatStartupShortcutPath -OverridePath $ShortcutPath
    if ($TimeoutSec -lt 1) { $TimeoutSec = 1 }

    $errors = New-Object System.Collections.Generic.List[string]
    $action = "already_running"
    $launched = $false

    try {
        $procMap = Get-DeskCatProcessMap
        $before = Get-DeskCatRunningTargets -Port $resolvedPort -ProcessMap $procMap
        $hudRunning = ($before.hudProcs.Count -gt 0) -or $before.hudMutexExists

        if (-not $hudRunning) {
            if (-not (Test-Path -LiteralPath $resolvedShortcut -PathType Leaf)) {
                throw "找不到開機捷徑：$resolvedShortcut。請先在 T3 DeskCat 設定啟用「開機自動啟動」以建立 Startup\T3 DeskCat.lnk（本腳本不自動修改開機捷徑，亦不退回直接 Start-Process）。"
            }
            foreach ($spid in $before.serverPids) {
                if ($procMap.ContainsKey($spid) -and $procMap[$spid].Name -notmatch '^node\.exe$') {
                    throw "連接埠 :$resolvedPort 目前被非 node.exe 進程佔用：PID $spid（$($procMap[$spid].Name)）。"
                }
            }
            Invoke-ExplorerDesktopShellExecute -FilePath $resolvedShortcut -Arguments "" -WorkingDirectory "" -Verb "open" -ShowCmd 0
            $launched = $true
            $action = "launched"
        }

        # 等待 HUD 與 :port 就緒
        $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSec)
        $afterMap = $null
        $after = $null
        while ($true) {
            $afterMap = Get-DeskCatProcessMap
            $after = Get-DeskCatRunningTargets -Port $resolvedPort -ProcessMap $afterMap
            $hudReady = ($after.hudProcs.Count -gt 0)
            $serverReady = ($after.serverPids.Count -gt 0) -and (Test-DeskCatPortOpen -Port $resolvedPort)
            if ($hudReady -and $serverReady) { break }
            if ([DateTime]::UtcNow -ge $deadline) { break }
            Start-Sleep -Milliseconds 300
        }

        # 迴圈結束後重抓一次行程表與目標，避免 Win32_Process 拍完後才啟動監聽造成的快照競態假失敗
        $afterMap = Get-DeskCatProcessMap
        $after = Get-DeskCatRunningTargets -Port $resolvedPort -ProcessMap $afterMap
        if (@($after.serverPids | Where-Object { -not $afterMap.ContainsKey([int]$_) }).Count -gt 0) {
            $afterMap = Get-DeskCatProcessMap
        }

        if ($after.hudProcs.Count -eq 0) {
            if ($after.hudMutexExists) {
                $errors.Add("偵測到 HUD 單實例 Mutex（Local\T3DeskCatWebHud），但找不到對應的 deskcat-hud.ps1 進程，無法驗證 Job 隔離。")
            } else {
                $errors.Add("等待 ${TimeoutSec}s 後仍未偵測到 deskcat-hud.ps1 進程。")
            }
        }
        if ($after.serverPids.Count -eq 0 -or -not (Test-DeskCatPortOpen -Port $resolvedPort)) {
            $errors.Add("等待 ${TimeoutSec}s 後仍未偵測到 :$resolvedPort 服務就緒。")
        }

        $callerInfo = Get-DeskCatCallerJobAncestors -CallerPid $PID -ProcessMap $afterMap -JobChecker $JobChecker
        $hudChecks = @()
        foreach ($hp in $after.hudProcs) {
            $chk = Test-DeskCatProcessOutsideCallerJob -TargetPid ([int]$hp.ProcessId) -ProcessMap $afterMap -CallerJobAncestorPids $callerInfo.jobAncestorPids -RequireDirectNoJob -JobChecker $JobChecker
            $hudChecks += $chk
            if (-not $chk.ok) {
                $errors.Add("HUD Job 隔離檢查失敗：$($chk.reason) 進程鏈：$(Format-DeskCatChainSummary $chk.chain)")
            }
        }

        $serverChecks = @()
        foreach ($spid in $after.serverPids) {
            if ($afterMap.ContainsKey($spid) -and $afterMap[$spid].Name -notmatch '^node\.exe$') {
                $errors.Add("連接埠 :$resolvedPort 監聽進程不是 node.exe：PID $spid（$($afterMap[$spid].Name)）。")
                continue
            }
            $chk = Test-DeskCatProcessOutsideCallerJob -TargetPid $spid -ProcessMap $afterMap -CallerJobAncestorPids $callerInfo.jobAncestorPids -JobChecker $JobChecker
            $serverChecks += $chk
            if (-not $chk.ok) {
                $errors.Add(":$resolvedPort Job 隔離檢查失敗：$($chk.reason) 進程鏈：$(Format-DeskCatChainSummary $chk.chain)")
            }
        }

        $result = [pscustomobject]@{
            ok           = ($errors.Count -eq 0)
            action       = $action
            launched     = $launched
            port         = $resolvedPort
            shortcutPath = $resolvedShortcut
            caller       = [pscustomobject]@{
                pid             = $callerInfo.callerPid
                inJob           = $callerInfo.callerInJob
                jobAncestorPids = $callerInfo.jobAncestorPids
            }
            hud          = $hudChecks
            server       = $serverChecks
            errors       = $errors.ToArray()
        }

        if ($Json) {
            [Console]::Out.WriteLine(($result | ConvertTo-Json -Depth 6))
        } else {
            if ($result.ok) {
                $verbText = if ($launched) { "已透過桌面 explorer.exe 啟動桌寵" } else { "桌寵已在執行（未重複啟動）" }
                [Console]::Out.WriteLine("[OK] $verbText，並通過 Job 隔離檢查（:$resolvedPort）。")
                foreach ($c in $hudChecks) {
                    [Console]::Out.WriteLine("  HUD    PID=$($c.pid) ($($c.name)) mode=$($c.mode) chain=$(Format-DeskCatChainSummary $c.chain)")
                }
                foreach ($c in $serverChecks) {
                    [Console]::Out.WriteLine("  SERVER PID=$($c.pid) ($($c.name)) mode=$($c.mode) chain=$(Format-DeskCatChainSummary $c.chain)")
                }
            } else {
                [Console]::Error.WriteLine("[FAIL] T3 DeskCat 獨立啟動／Job 隔離檢查失敗（action=$action, port=$resolvedPort）：")
                foreach ($e in $errors) {
                    [Console]::Error.WriteLine("  - $e")
                }
            }
        }

        if (-not $result.ok) { return 1 }
        return 0
    } catch {
        $msg = $_.Exception.Message
        if ($Json) {
            [Console]::Out.WriteLine(([pscustomobject]@{
                ok           = $false
                action       = $action
                launched     = $launched
                port         = $resolvedPort
                shortcutPath = $resolvedShortcut
                errors       = @($msg)
            } | ConvertTo-Json -Depth 5))
        } else {
            [Console]::Error.WriteLine("[FAIL] T3 DeskCat 獨立啟動失敗：$msg")
        }
        return 1
    }
}

if ($MyInvocation.InvocationName -ne ".") {
    $ErrorActionPreference = "Stop"
    try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}
    $code = Invoke-DeskCatDetachedLaunch -ShortcutPath $ShortcutPath -Port $Port -TimeoutSec $TimeoutSec -Json:$Json
    exit ([int]$code)
}
