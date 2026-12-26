$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$settingsPath = Join-Path (Join-Path $env:APPDATA "t3-deskcat") "settings.json"
$port = 8765
if ($env:DESKCAT_PORT) {
    $ep = 0
    if ([int]::TryParse($env:DESKCAT_PORT, [ref]$ep) -and $ep -ge 1024 -and $ep -le 65535) { $port = $ep }
} elseif (Test-Path $settingsPath) {
    try {
        $s = Get-Content $settingsPath -Raw | ConvertFrom-Json
        if ($null -ne $s.mobilePort) {
            $p = [int]$s.mobilePort
            if ($p -ge 1024 -and $p -le 65535) { $port = $p }
        }
    } catch {}
}
$url = "http://127.0.0.1:$port"

function Test-PortOpen {
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect("127.0.0.1", $port, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
        if ($ok) { $client.EndConnect($iar) }
        $client.Close()
        return $ok
    } catch {
        return $false
    }
}

if (-not (Test-PortOpen)) {
    $launchScript = Join-Path $PSScriptRoot "launch-hud-detached.ps1"
    $detachedHelper = Join-Path $PSScriptRoot "lib\detached-launch.ps1"
    $startupShortcut = Join-Path ([Environment]::GetFolderPath("Startup")) "T3 DeskCat.lnk"
    if ((Test-Path -LiteralPath $launchScript) -and (Test-Path -LiteralPath $startupShortcut -PathType Leaf)) {
        & $launchScript -Port $port
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to launch detached T3 DeskCat via $launchScript (exit $LASTEXITCODE)"
        }
    } elseif (Test-Path -LiteralPath $detachedHelper) {
        . $detachedHelper
        $conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
        Invoke-ExplorerDesktopShellExecute -FilePath $conhost -Arguments "--headless node server/index.mjs" -WorkingDirectory $repoRoot -Verb "open" -ShowCmd 0
        for ($i = 0; $i -lt 25; $i++) {
            if (Test-PortOpen) { break }
            Start-Sleep -Milliseconds 200
        }
        if (-not (Test-PortOpen)) {
            throw "Failed to start detached T3 DeskCat server on port $port within 5s"
        }
        $afterMap = Get-DeskCatProcessMap
        $after = Get-DeskCatRunningTargets -Port $port -ProcessMap $afterMap
        if (@($after.serverPids | Where-Object { -not $afterMap.ContainsKey([int]$_) }).Count -gt 0) {
            $afterMap = Get-DeskCatProcessMap
        }
        if ($after.serverPids.Count -eq 0) {
            throw "Started T3 DeskCat server on port $port but could not locate listening PID for Job verification"
        }
        $callerInfo = Get-DeskCatCallerJobAncestors -CallerPid $PID -ProcessMap $afterMap
        foreach ($spid in $after.serverPids) {
            $chk = Test-DeskCatProcessOutsideCallerJob -TargetPid $spid -ProcessMap $afterMap -CallerJobAncestorPids $callerInfo.jobAncestorPids
            if (-not $chk.ok) {
                throw "Detached server Job verification failed on port ${port}: $($chk.reason)"
            }
        }
    } else {
        throw "Missing detached launcher helper: $detachedHelper"
    }
}

$edgeCandidates = @(
    "$env:ProgramFiles (x86)\Microsoft\Edge\Application\msedge.exe",
    "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
    "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
)
$edge = $edgeCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($edge) {
    Start-Process -FilePath $edge -ArgumentList "--app=$url"
} else {
    Start-Process $url
}
