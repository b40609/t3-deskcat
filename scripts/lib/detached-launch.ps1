# T3 DeskCat — 獨立啟動與 Windows Job Object 檢測共用函式庫
#
# 注意：本檔案刻意不宣告頂層 param(...)，專供其他腳本以 dot-source（. ...）載入，
# 避免覆寫呼叫者 script scope 的 $port / $script:port 等變數。
# 本檔案絕不呼叫 Start-Process、絕不建立排程工作、絕不修改開機捷徑。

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

    # 針對由獨立 conhost.exe --headless 啟動的 node.exe：
    # Windows 的 conhost.exe 可能為子進程建立獨立私有 console Job，使 node.exe 自身回報 in_job，
    # 但只要直接父進程為 conhost.exe、且所有活著上層祖先全為 no_job 且完全不經過呼叫者 Job 祖先鏈，
    # 即可確認其私有 Job 非繼承自呼叫者／T3 Code 或其他外部 IDE Job。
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
    if ($parent.name -notmatch '^conhost\.exe$') {
        return [pscustomobject]@{
            ok     = $false
            pid    = $self.pid
            name   = $self.name
            inJob  = $self.inJob
            mode   = "failed"
            reason = "進程 PID $($self.pid)（$($self.name)）處於 Job 內（in_job），且父進程 PID $($parent.pid)（$($parent.name)）非 conhost.exe，無法確認為獨立 console 私有 Job。"
            chain  = $chain
        }
    }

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

function Test-DeskCatHudCommandLine {
    param([string]$CommandLine)
    if ([string]::IsNullOrWhiteSpace($CommandLine)) { return $false }
    # 排除外層以 -Command / -EncodedCommand 包裹字串的情況（避免引數內文字被誤判為 HUD）
    if ($CommandLine -match '(?i)(?:^|\s)-(?:c|cmd|command|e|ec|enc|encodedcommand)(?:\s|:)') { return $false }
    # 排除預覽渲染與自測模式
    if ($CommandLine -match '(?i)(?:^|\s)-(?:RenderPreviewPng|SelfTestPanel|SelfTestMultiMonitor)(?:\s|:|$)') { return $false }
    # 只接受 -f / -file 後接空白或冒號，檔名前須為路徑分隔符或起始邊界，不誤中 my-deskcat-hud.ps1 或跨參數字串
    return ($CommandLine -match '(?i)(?:^|\s)-(?:f|file)(?:\s+|:)(?:"(?:[^"\r\n]*[\\/])?deskcat-hud\.ps1"|''(?:[^''\r\n]*[\\/])?deskcat-hud\.ps1''|(?:[^\s"''\r\n]*[\\/])?deskcat-hud\.ps1)(?:\s|$)')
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
            (Test-DeskCatHudCommandLine -CommandLine $_.CommandLine)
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
