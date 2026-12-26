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
#   - 被 dot-source（. .\scripts\launch-hud-detached.ps1）時僅載入函式，不執行主流程。
param(
    [string]$ShortcutPath = "",
    [int]$Port = 0,
    [int]$TimeoutSec = 30,
    [switch]$Json
)

if (-not ("DeskCatJobProbe" -as [type])) {
    Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DeskCatJobProbe {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr h);
    public static string Check(int pid) {
        IntPtr h = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
        if (h == IntPtr.Zero) return "open_err_" + Marshal.GetLastWin32Error();
        try {
            bool res;
            if (!IsProcessInJob(h, IntPtr.Zero, out res)) return "query_err_" + Marshal.GetLastWin32Error();
            return res ? "in_job" : "no_job";
        } finally {
            CloseHandle(h);
        }
    }
}
"@
}

function Get-DeskCatConfiguredPort {
    param([int]$OverridePort = 0)
    if ($OverridePort -ge 1024 -and $OverridePort -le 65535) { return $OverridePort }
    if ($env:DESKCAT_PORT) {
        $ep = 0
        if ([int]::TryParse($env:DESKCAT_PORT, [ref]$ep) -and $ep -ge 1024 -and $ep -le 65535) { return $ep }
    }
    $settingsPath = Join-Path (Join-Path $env:APPDATA "t3-deskcat") "settings.json"
    if (Test-Path -LiteralPath $settingsPath) {
        try {
            $s = Get-Content -LiteralPath $settingsPath -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $s.mobilePort) {
                $p = [int]$s.mobilePort
                if ($p -ge 1024 -and $p -le 65535) { return $p }
            }
        } catch {}
    }
    return 8765
}

function Get-DeskCatStartupShortcutPath {
    param([string]$OverridePath = "")
    if (-not [string]::IsNullOrWhiteSpace($OverridePath)) { return $OverridePath }
    return (Join-Path ([Environment]::GetFolderPath("Startup")) "T3 DeskCat.lnk")
}

function Test-DeskCatPortOpen {
    param([int]$Port)
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect("127.0.0.1", $Port, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
        if ($ok) { $client.EndConnect($iar) }
        $client.Close()
        return $ok
    } catch {
        return $false
    }
}

function Test-DeskCatHudMutexExists {
    try {
        $m = [System.Threading.Mutex]::OpenExisting("Local\T3DeskCatWebHud")
        $m.Dispose()
        return $true
    } catch [System.Threading.WaitHandleCannotBeOpenedException] {
        return $false
    } catch [System.UnauthorizedAccessException] {
        return $true
    } catch {
        return $false
    }
}

function Get-DeskCatProcessMap {
    $map = @{}
    $all = Get-CimInstance Win32_Process -ErrorAction Stop | Select-Object ProcessId, ParentProcessId, Name, CommandLine, CreationDate
    foreach ($p in $all) {
        $id = [int]$p.ProcessId
        $map[$id] = [pscustomobject]@{
            ProcessId       = $id
            ParentProcessId = [int]$p.ParentProcessId
            Name            = [string]$p.Name
            CommandLine     = if ($null -ne $p.CommandLine) { [string]$p.CommandLine } else { "" }
            CreationDate    = $p.CreationDate
        }
    }
    return $map
}

function Get-DeskCatLiveAncestry {
    param(
        [Parameter(Mandatory = $true)][int]$StartPid,
        [Parameter(Mandatory = $true)][hashtable]$ProcessMap,
        [scriptblock]$JobChecker = $null
    )
    if ($null -eq $JobChecker) {
        $JobChecker = { param([int]$targetPid) [DeskCatJobProbe]::Check($targetPid) }
    }
    $chain = New-Object System.Collections.Generic.List[object]
    $seen = @{}
    $curPid = $StartPid
    $childCreated = $null

    while ($curPid -gt 0 -and -not $seen.ContainsKey($curPid) -and $ProcessMap.ContainsKey($curPid)) {
        $proc = $ProcessMap[$curPid]
        if ($null -ne $childCreated -and $proc.CreationDate -is [datetime] -and $childCreated -is [datetime]) {
            if ($proc.CreationDate -gt $childCreated) {
                # 父 PID 已被新進程重用，停止沿用假父節點
                break
            }
        }
        $seen[$curPid] = $true
        $inJob = [string](& $JobChecker $curPid)
        $chain.Add([pscustomobject]@{
            pid          = $proc.ProcessId
            name         = $proc.Name
            parentPid    = $proc.ParentProcessId
            inJob        = $inJob
            creationDate = if ($proc.CreationDate -is [datetime]) { $proc.CreationDate.ToString("o") } else { [string]$proc.CreationDate }
        })
        $childCreated = $proc.CreationDate
        $nextPid = [int]$proc.ParentProcessId
        if ($nextPid -eq $curPid) { break }
        $curPid = $nextPid
    }
    return $chain.ToArray()
}

function Get-DeskCatCallerJobAncestors {
    param(
        [int]$CallerPid = $PID,
        [Parameter(Mandatory = $true)][hashtable]$ProcessMap,
        [scriptblock]$JobChecker = $null
    )
    $callerChain = @(Get-DeskCatLiveAncestry -StartPid $CallerPid -ProcessMap $ProcessMap -JobChecker $JobChecker)
    $jobAncestors = New-Object System.Collections.Generic.List[int]
    $callerInJob = if ($callerChain.Count -gt 0) { $callerChain[0].inJob } else { "unknown" }

    for ($i = 0; $i -lt $callerChain.Count; $i++) {
        $node = $callerChain[$i]
        if ($i -eq 0) {
            [void]$jobAncestors.Add([int]$node.pid)
            if ($node.inJob -eq "no_job") { break }
            continue
        }
        if ($node.inJob -eq "no_job") { break }
        [void]$jobAncestors.Add([int]$node.pid)
    }

    return [pscustomobject]@{
        callerPid       = $CallerPid
        callerInJob     = $callerInJob
        jobAncestorPids = $jobAncestors.ToArray()
        callerChain     = $callerChain
    }
}

function Test-DeskCatProcessOutsideCallerJob {
    param(
        [Parameter(Mandatory = $true)][int]$TargetPid,
        [Parameter(Mandatory = $true)][hashtable]$ProcessMap,
        [Parameter(Mandatory = $true)][int[]]$CallerJobAncestorPids,
        [switch]$RequireDirectNoJob,
        [scriptblock]$JobChecker = $null
    )
    if (-not $ProcessMap.ContainsKey($TargetPid)) {
        return [pscustomobject]@{
            ok     = $false
            pid    = $TargetPid
            name   = ""
            inJob  = "not_found"
            mode   = "failed"
            reason = "找不到目標進程 PID $TargetPid（可能已退出）。"
            chain  = @()
        }
    }

    $chain = @(Get-DeskCatLiveAncestry -StartPid $TargetPid -ProcessMap $ProcessMap -JobChecker $JobChecker)
    $self = $chain[0]

    foreach ($node in $chain) {
        if ($CallerJobAncestorPids -contains [int]$node.pid) {
            return [pscustomobject]@{
                ok     = $false
                pid    = $self.pid
                name   = $self.name
                inJob  = $self.inJob
                mode   = "failed"
                reason = "進程 PID $($self.pid)（$($self.name)）仍在呼叫者進程樹／Job 內（共同祖先：PID $($node.pid) $($node.name)）。"
                chain  = $chain
            }
        }
    }

    if ($self.inJob -ne "no_job" -and $self.inJob -ne "in_job") {
        return [pscustomobject]@{
            ok     = $false
            pid    = $self.pid
            name   = $self.name
            inJob  = $self.inJob
            mode   = "failed"
            reason = "無法查詢進程 PID $($self.pid)（$($self.name)）的 Windows Job 狀態：$($self.inJob)。"
            chain  = $chain
        }
    }

    if ($self.inJob -eq "no_job") {
        return [pscustomobject]@{
            ok     = $true
            pid    = $self.pid
            name   = $self.name
            inJob  = "no_job"
            mode   = "no_job"
            reason = "已確認不在任何 Windows Job Object 內（no_job）。"
            chain  = $chain
        }
    }

    if ($RequireDirectNoJob) {
        return [pscustomobject]@{
            ok     = $false
            pid    = $self.pid
            name   = $self.name
            inJob  = $self.inJob
            mode   = "failed"
            reason = "HUD 進程 PID $($self.pid)（$($self.name)）處於 Windows Job Object 內（in_job），預期應為 no_job。"
            chain  = $chain
        }
    }

    # 針對例如由獨立 conhost.exe --headless 啟動的 node.exe：
    # Windows 的 conhost.exe 可能為子進程建立獨立私有 console Job，使 node.exe 自身回報 in_job，
    # 但只要活著的直接父進程（含更上層活著祖先）全為 no_job 且完全不經過呼叫者 Job 祖先鏈，
    # 即可確認其私有 Job 非繼承自呼叫者／T3 Code。
    if ($chain.Count -lt 2) {
        return [pscustomobject]@{
            ok     = $false
            pid    = $self.pid
            name   = $self.name
            inJob  = $self.inJob
            mode   = "failed"
            reason = "進程 PID $($self.pid)（$($self.name)）處於 Job 內（in_job），且父進程（PID $($self.parentPid)）已不存在，無法證明脫離呼叫者／T3 Code Job。"
            chain  = $chain
        }
    }

    $inJobAncestors = @($chain | Select-Object -Skip 1 | Where-Object { $_.inJob -ne "no_job" })
    if ($inJobAncestors.Count -gt 0) {
        $bad = $inJobAncestors[0]
        return [pscustomobject]@{
            ok     = $false
            pid    = $self.pid
            name   = $self.name
            inJob  = $self.inJob
            mode   = "failed"
            reason = "進程 PID $($self.pid)（$($self.name)）處於 Job 內（in_job），且上層祖先 PID $($bad.pid)（$($bad.name)）亦非 no_job（$($bad.inJob)），無法保證脫離呼叫者／外部終端 Job。"
            chain  = $chain
        }
    }

    $parent = $chain[1]
    return [pscustomobject]@{
        ok     = $true
        pid    = $self.pid
        name   = $self.name
        inJob  = "in_job"
        mode   = "no_job_parent"
        reason = "由獨立 no_job 父進程（PID $($parent.pid) $($parent.name)）啟動，上層祖先全為 no_job 且未經呼叫者 Job。"
        chain  = $chain
    }
}

function Invoke-ExplorerDesktopShellExecute {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string]$Arguments = "",
        [string]$WorkingDirectory = "",
        [string]$Verb = "open",
        [int]$ShowCmd = 0
    )
    if (-not (Test-Path -LiteralPath $FilePath)) {
        throw "找不到要啟動的目標檔案：$FilePath"
    }
    $shell = New-Object -ComObject Shell.Application
    # SWC_DESKTOP = 8, SWFO_NEEDDISPATCH = 1
    [int]$hwnd = 0
    $desktopWin = $shell.Windows().FindWindowSW(0, $null, 8, [ref]$hwnd, 1)
    if (-not $desktopWin) {
        throw "無法取得桌面 explorer.exe 的 ShellWindow（SWC_DESKTOP）；請確認目前有互動式桌面工作階段且 explorer.exe 正在執行。"
    }
    $app = $desktopWin.Document.Application
    if (-not $app) {
        throw "無法取得桌面 explorer.exe 的 ShellDispatch 物件（Document.Application 為空）。"
    }
    $app.ShellExecute($FilePath, $Arguments, $WorkingDirectory, $Verb, $ShowCmd)
}

function Get-DeskCatRunningTargets {
    param(
        [Parameter(Mandatory = $true)][int]$Port,
        [Parameter(Mandatory = $true)][hashtable]$ProcessMap
    )
    $hudProcs = @(
        $ProcessMap.Values | Where-Object {
            ($_.ProcessId -ne $PID) -and
            ($_.Name -match '^(powershell|pwsh)\.exe$') -and
            ($_.CommandLine -match '(?i)(?:^|\s)-(?:f|file)\s+["'']?[^"''\r\n]*deskcat-hud\.ps1(?:["'']|\s|$)') -and
            ($_.CommandLine -notmatch '-(RenderPreviewPng|SelfTestPanel|SelfTestMultiMonitor)\b')
        } | Sort-Object ProcessId
    )
    $serverPids = @(
        Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue |
            Select-Object -ExpandProperty OwningProcess -Unique |
            Where-Object { $_ -gt 0 } |
            ForEach-Object { [int]$_ } |
            Sort-Object
    )
    return [pscustomobject]@{
        hudProcs       = $hudProcs
        hudMutexExists = (Test-DeskCatHudMutexExists)
        serverPids     = $serverPids
    }
}

function Format-DeskCatChainSummary {
    param([object[]]$Chain)
    if (-not $Chain -or $Chain.Count -eq 0) { return "(無祖先鏈)" }
    return (($Chain | ForEach-Object { "$($_.name)#$($_.pid)[$($_.inJob)]" }) -join " -> ")
}

function Invoke-DeskCatDetachedLaunch {
    param(
        [string]$ShortcutPath = "",
        [int]$Port = 0,
        [int]$TimeoutSec = 30,
        [switch]$Json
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

        $callerInfo = Get-DeskCatCallerJobAncestors -CallerPid $PID -ProcessMap $afterMap
        $hudChecks = @()
        foreach ($hp in $after.hudProcs) {
            $chk = Test-DeskCatProcessOutsideCallerJob -TargetPid ([int]$hp.ProcessId) -ProcessMap $afterMap -CallerJobAncestorPids $callerInfo.jobAncestorPids -RequireDirectNoJob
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
            $chk = Test-DeskCatProcessOutsideCallerJob -TargetPid $spid -ProcessMap $afterMap -CallerJobAncestorPids $callerInfo.jobAncestorPids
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
                pid         = $callerInfo.callerPid
                inJob       = $callerInfo.callerInJob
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
