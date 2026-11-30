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
    $conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
    Start-Process -FilePath $conhost `
        -ArgumentList "--headless node server/index.mjs" `
        -WorkingDirectory $repoRoot `
        -WindowStyle Hidden

    for ($i = 0; $i -lt 25; $i++) {
        if (Test-PortOpen) { break }
        Start-Sleep -Milliseconds 200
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
