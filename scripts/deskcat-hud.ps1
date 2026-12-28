# T3 DeskCat Web Edition — Native-feel Floating HUD + System Tray + Global Hotkey + Adjacent WebView2 Panel
# 100% signed runtime (Windows powershell.exe + .NET WPF/WinForms + Microsoft.Web.WebView2 + official node.exe).
# Zero unsigned binaries, zero Task Scheduler.
param(
    [string]$RenderPreviewPng = "",
    [string]$PreviewFixture = "",
    [switch]$SelfTestPanel,
    [switch]$SelfTestMultiMonitor
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.Drawing, System.Windows.Forms

$repoRoot = Split-Path -Parent $PSScriptRoot
$appDataDir = Join-Path $env:APPDATA "t3-deskcat"
$settingsPath = Join-Path $appDataDir "settings.json"
$posPath = Join-Path $appDataDir "web-hud-pos.json"
$panelGeomPath = Join-Path $appDataDir "web-panel-geom.json"
$wv2UserDataDir = if ($SelfTestPanel) {
    Join-Path $env:TEMP ("t3-deskcat-wv2-selftest-" + $PID)
} else {
    Join-Path $env:LOCALAPPDATA "T3 DeskCat\WebView2Hud"
}
$iconPath = Join-Path $repoRoot "src-tauri\icons\icon.ico"

function Get-ConfiguredPort {
    if ($env:DESKCAT_PORT) {
        $ep = 0
        if ([int]::TryParse($env:DESKCAT_PORT, [ref]$ep) -and $ep -ge 1024 -and $ep -le 65535) { return $ep }
    }
    if (Test-Path $settingsPath) {
        try {
            $s = Get-Content $settingsPath -Raw | ConvertFrom-Json
            if ($null -ne $s.mobilePort) {
                $p = [int]$s.mobilePort
                if ($p -ge 1024 -and $p -le 65535) { return $p }
            }
        } catch {}
    }
    return 8765
}

$script:port = Get-ConfiguredPort
$script:baseUrl = "http://127.0.0.1:$($script:port)"
$script:panelUrl = "$($script:baseUrl)/panel.html?host=desktop"

# ---- Win32 helper: DWM dark/light rounded corners, global hotkeys, mouse state, DLL dir
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DeskCatWin32 {
    [DllImport("dwmapi.dll", PreserveSig = true)]
    public static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool SetDllDirectory(string lpPathName);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int vKey);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetCursorPos(out POINT lpPoint);

    public const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
    public const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
    public const int DWMWCP_ROUND = 2;
    public const int WM_HOTKEY = 0x0312;
    public const int VK_LBUTTON = 0x01;

    public static bool IsLeftMouseDown() {
        return (GetAsyncKeyState(VK_LBUTTON) & 0x8000) != 0;
    }

    public static void ApplyWindowChrome(IntPtr hwnd, bool dark) {
        if (hwnd == IntPtr.Zero) return;
        int d = dark ? 1 : 0;
        DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref d, sizeof(int));
        int round = DWMWCP_ROUND;
        DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref round, sizeof(int));
    }
}
"@

function Find-SignedWebView2Dir {
    $candidates = New-Object System.Collections.Generic.List[string]
    $teamsBase = Join-Path $env:LOCALAPPDATA "Microsoft\TeamsMeetingAdd-in"
    if (Test-Path $teamsBase) {
        Get-ChildItem $teamsBase -Directory -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending |
            ForEach-Object { $candidates.Add((Join-Path $_.FullName "x64")) }
    }
    foreach ($ed in @("BuildTools", "Community", "Professional", "Enterprise")) {
        $candidates.Add("C:\Program Files (x86)\Microsoft Visual Studio\2022\$ed\Common7\IDE\PrivateAssemblies")
        $candidates.Add("C:\Program Files\Microsoft Visual Studio\2022\$ed\Common7\IDE\PrivateAssemblies")
    }
    $candidates.Add("C:\Program Files\GIGABYTE\Control Center")

    foreach ($dir in $candidates) {
        if (-not (Test-Path $dir)) { continue }
        $wpf = Join-Path $dir "Microsoft.Web.WebView2.Wpf.dll"
        $core = Join-Path $dir "Microsoft.Web.WebView2.Core.dll"
        if (-not ((Test-Path $wpf) -and (Test-Path $core))) { continue }
        $loader = $null
        foreach ($rel in @("runtimes\win-x64\native\WebView2Loader.dll", "WebView2Loader.dll")) {
            $p = Join-Path $dir $rel
            if (Test-Path $p) { $loader = Split-Path -Parent $p; break }
        }
        if ($loader) { return @{ ManagedDir = $dir; NativeDir = $loader } }
    }
    return $null
}

$script:wv2Loaded = $false
$wv2Info = Find-SignedWebView2Dir
if ($wv2Info) {
    try {
        [void][DeskCatWin32]::SetDllDirectory($wv2Info.NativeDir)
        $env:PATH = "$($wv2Info.NativeDir);$env:PATH"
        [System.Reflection.Assembly]::LoadFrom((Join-Path $wv2Info.ManagedDir "Microsoft.Web.WebView2.Core.dll")) | Out-Null
        [System.Reflection.Assembly]::LoadFrom((Join-Path $wv2Info.ManagedDir "Microsoft.Web.WebView2.Wpf.dll")) | Out-Null
        $script:wv2Loaded = $true
    } catch {
        $script:wv2Loaded = $false
    }
}

# ---- Single-instance guard + toggle event
$mutex = $null
$toggleEvent = $null
$isTestMode = [bool]$RenderPreviewPng -or [bool]$SelfTestPanel -or [bool]$SelfTestMultiMonitor
if (-not $isTestMode) {
    $createdNew = $false
    $mutex = New-Object System.Threading.Mutex($true, "Local\T3DeskCatWebHud", [ref]$createdNew)
    $toggleEvent = New-Object System.Threading.EventWaitHandle($false, [System.Threading.EventResetMode]::AutoReset, "Local\T3DeskCatWebHudToggle")
    if (-not $createdNew) {
        try { [void]$toggleEvent.Set() } catch {}
        $toggleEvent.Dispose()
        exit 0
    }
}

function Set-ServerPort([int]$NewPort) {
    if ($NewPort -lt 1024 -or $NewPort -gt 65535) { return }
    if ($NewPort -eq $script:port) { return }
    $script:port = $NewPort
    $script:baseUrl = "http://127.0.0.1:$($script:port)"
    $script:panelUrl = "$($script:baseUrl)/panel.html?host=desktop"
    if ($script:webView -and $script:webView.CoreWebView2) {
        try { $script:webView.Source = [Uri]$script:panelUrl } catch {}
    }
}

function Test-PortOpen {
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect("127.0.0.1", $script:port, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(250, $false)
        if ($ok) { $client.EndConnect($iar) }
        $client.Close()
        return $ok
    } catch {
        return $false
    }
}

$script:detachedHelperLoaded = $false
$detachedHelperPath = Join-Path $PSScriptRoot "lib\detached-launch.ps1"
if (Test-Path -LiteralPath $detachedHelperPath) {
    try {
        . $detachedHelperPath
        $script:detachedHelperLoaded = $true
    } catch {
        $script:detachedHelperLoaded = $false
    }
}

function Ensure-WebServer {
    if (Test-PortOpen) { return $true }
    $conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
    $started = $false
    if ($script:detachedHelperLoaded -and (Get-Command Invoke-ExplorerDesktopShellExecute -ErrorAction SilentlyContinue)) {
        try {
            Invoke-ExplorerDesktopShellExecute -FilePath $conhost -Arguments "--headless node server/index.mjs" -WorkingDirectory $repoRoot -Verb "open" -ShowCmd 0
            $started = $true
        } catch {
            $started = $false
        }
    }
    if (-not $started) {
        # 僅在 HUD 自身已確認不在任何 Windows Job Object 內時才退回 Start-Process，
        # 避免誤從終端／T3 Code Job 直接啟動 HUD 時把 :8765 一併拉進呼叫者 Job。
        $selfJob = if ("DeskCatJobProbe" -as [type]) { [DeskCatJobProbe]::Check($PID) } else { "unknown" }
        if ($selfJob -ne "no_job") {
            return $false
        }
        Start-Process -FilePath $conhost `
            -ArgumentList "--headless node server/index.mjs" `
            -WorkingDirectory $repoRoot `
            -WindowStyle Hidden
    }
    for ($i = 0; $i -lt 30; $i++) {
        if (Test-PortOpen) { return $true }
        Start-Sleep -Milliseconds 200
    }
    return $false
}

function Open-CockpitApp([string]$Tab = "", [string]$ProjectId = "", [string]$SpecId = "", [string]$NextAc = "") {
    $q = "host=desktop"
    if ($Tab) { $q += "&tab=$([Uri]::EscapeDataString($Tab))" }
    if ($ProjectId) { $q += "&project=$([Uri]::EscapeDataString($ProjectId))" }
    if ($SpecId) { $q += "&spec=$([Uri]::EscapeDataString($SpecId))" }
    if ($NextAc) { $q += "&ac=$([Uri]::EscapeDataString($NextAc))" }
    $targetUrl = "$($script:baseUrl)/cockpit.html?$q"
    $edgeCandidates = @(
        "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe",
        "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
        "$env:LOCALAPPDATA\Microsoft\Edge\Application\msedge.exe"
    )
    $edge = $edgeCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
    if ($edge) {
        Start-Process -FilePath $edge -ArgumentList "--app=$targetUrl"
    } else {
        Start-Process $targetUrl
    }
}

function Open-InBrowser {
    $openScript = Join-Path $PSScriptRoot "open-web-app.ps1"
    if (Test-Path $openScript) {
        $conhost = Join-Path $env:SystemRoot "System32\conhost.exe"
        Start-Process -FilePath $conhost `
            -ArgumentList "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$openScript`"" `
            -WindowStyle Hidden
    } else {
        Start-Process $script:baseUrl
    }
}

function Invoke-DeskCatApi([string]$Cmd, $Payload = $null) {
    $uri = "$($script:baseUrl)/api/invoke/$Cmd"
    $req = [System.Net.HttpWebRequest]::Create($uri)
    $req.Method = "POST"
    $req.ContentType = "application/json"
    $req.Headers.Add("X-DeskCat-Invoke", "1")
    $req.Timeout = 4000
    $req.ReadWriteTimeout = 4000
    $json = if ($null -ne $Payload) { $Payload | ConvertTo-Json -Compress -Depth 6 } else { "{}" }
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($json)
    $req.ContentLength = $bytes.Length
    $stream = $req.GetRequestStream()
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Close()
    $resp = $req.GetResponse()
    try {
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        $raw = $reader.ReadToEnd()
        $reader.Close()
        if ([string]::IsNullOrWhiteSpace($raw) -or $raw -eq "null") { return $null }
        return ($raw | ConvertFrom-Json)
    } finally {
        $resp.Close()
    }
}

function Is-SystemDarkTheme {
    try {
        $v = Get-ItemPropertyValue -Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize" -Name "AppsUseLightTheme" -ErrorAction Stop
        return ([int]$v -eq 0)
    } catch {
        return $true
    }
}

function Resolve-IsDark($settings) {
    $ap = if ($settings -and $settings.appearance) { [string]$settings.appearance } else { "dark" }
    if ($ap -eq "light") { return $false }
    if ($ap -eq "dark") { return $true }
    return (Is-SystemDarkTheme)
}

function Get-Brush([string]$Hex) {
    $bc = New-Object System.Windows.Media.BrushConverter
    $b = $bc.ConvertFromString($Hex)
    $b.Freeze()
    return $b
}

$palDark = @{
    Bg      = Get-Brush "#EB14171F"
    Border  = Get-Brush "#2EFFFFFF"
    Track   = Get-Brush "#24FFFFFF"
    Text    = Get-Brush "#F2F4F8"
    Muted   = Get-Brush "#9BA2B1"
    PanelBg = Get-Brush "#FF0E1015"
    PanelBd = Get-Brush "#24FFFFFF"
    WvBg    = [System.Drawing.Color]::FromArgb(255, 14, 16, 21)
}
$palLight = @{
    Bg      = Get-Brush "#F2F6F8FC"
    Border  = Get-Brush "#26000000"
    Track   = Get-Brush "#18000000"
    Text    = Get-Brush "#14171F"
    Muted   = Get-Brush "#5D6575"
    PanelBg = Get-Brush "#FFF2F4F8"
    PanelBd = Get-Brush "#26000000"
    WvBg    = [System.Drawing.Color]::FromArgb(255, 242, 244, 248)
}

$brushGood    = Get-Brush "#34C759"
$brushWarn    = Get-Brush "#FFD15C"
$brushWarnLt  = Get-Brush "#B87A00"
$brushBad     = Get-Brush "#FF851B"
$brushBadLt   = Get-Brush "#C85A00"
$brushOut     = Get-Brush "#6C7486"
$brushClaude  = Get-Brush "#E07A47"
$brushAg      = Get-Brush "#4F8BFF"
$brushCodex   = Get-Brush "#38C98F"

function Get-ToneBrush([int]$Pct, [int]$WorkTh, [int]$SleepTh, [bool]$IsDark) {
    if ($Pct -le 0) { return $brushOut }
    if ($Pct -lt $SleepTh) { return $(if ($IsDark) { $brushBad } else { $brushBadLt }) }
    if ($Pct -le $WorkTh) { return $(if ($IsDark) { $brushWarn } else { $brushWarnLt }) }
    return $brushGood
}

function Get-ProviderBrush([string]$Prov) {
    switch ($Prov) {
        "claude"      { return $brushClaude }
        "antigravity" { return $brushAg }
        "codex"       { return $brushCodex }
        default       { return $palDark.Muted }
    }
}

function Convert-DataUrlToImage([string]$DataUrl) {
    if ([string]::IsNullOrWhiteSpace($DataUrl)) { return $null }
    $comma = $DataUrl.IndexOf(",")
    if ($comma -lt 0) { return $null }
    try {
        $bytes = [Convert]::FromBase64String($DataUrl.Substring($comma + 1))
        $ms = New-Object System.IO.MemoryStream(, $bytes)
        $bmp = New-Object System.Windows.Media.Imaging.BitmapImage
        $bmp.BeginInit()
        $bmp.CacheOption = [System.Windows.Media.Imaging.BitmapCacheOption]::OnLoad
        $bmp.StreamSource = $ms
        $bmp.EndInit()
        $bmp.Freeze()
        $ms.Dispose()
        return $bmp
    } catch {
        return $null
    }
}

function Parse-Hotkey([string]$Combo) {
    if ([string]::IsNullOrWhiteSpace($Combo)) { return $null }
    $mods = [uint32]0
    $vk = [uint32]0
    foreach ($rawPart in ($Combo -split "\+")) {
        $p = $rawPart.Trim()
        if (-not $p) { continue }
        switch -Regex ($p) {
            "^(Ctrl|Control)$"  { $mods = $mods -bor 0x0002; continue }
            "^Alt$"             { $mods = $mods -bor 0x0001; continue }
            "^Shift$"           { $mods = $mods -bor 0x0004; continue }
            "^(Super|Win|Meta)$"{ $mods = $mods -bor 0x0008; continue }
            "^[A-Za-z]$"        { $vk = [uint32][char]($p.ToUpper()[0]); continue }
            "^[0-9]$"           { $vk = [uint32][char]($p[0]); continue }
            "^F([1-9]|1[0-2])$" { $vk = [uint32](0x6F + [int]$Matches[1]); continue }
            "^Space$"           { $vk = 0x20; continue }
            "^Tab$"             { $vk = 0x09; continue }
            "^Enter$"           { $vk = 0x0D; continue }
            "^Up$"              { $vk = 0x26; continue }
            "^Down$"            { $vk = 0x28; continue }
            "^Left$"            { $vk = 0x25; continue }
            "^Right$"           { $vk = 0x27; continue }
            "^Insert$"          { $vk = 0x2D; continue }
            "^Delete$"          { $vk = 0x2E; continue }
            "^Home$"            { $vk = 0x24; continue }
            "^End$"             { $vk = 0x23; continue }
            "^PageUp$"          { $vk = 0x21; continue }
            "^PageDown$"        { $vk = 0x22; continue }
            "^Backquote$"       { $vk = 0xC0; continue }
            "^Minus$"           { $vk = 0xBD; continue }
            "^Equal$"           { $vk = 0xBB; continue }
            "^BracketLeft$"     { $vk = 0xDB; continue }
            "^BracketRight$"    { $vk = 0xDD; continue }
            "^Backslash$"       { $vk = 0xDC; continue }
            "^Semicolon$"       { $vk = 0xBA; continue }
            "^Quote$"           { $vk = 0xDE; continue }
            "^Comma$"           { $vk = 0xBC; continue }
            "^Period$"          { $vk = 0xBE; continue }
            "^Slash$"           { $vk = 0xBF; continue }
        }
    }
    if ($vk -eq 0) { return $null }
    return @{ Mods = $mods; Vk = $vk }
}

function Get-DpiScale($Visual = $null) {
    if ($null -ne $Visual) {
        try {
            $src = [System.Windows.PresentationSource]::FromVisual($Visual)
            if ($src -and $src.CompositionTarget) {
                $m = $src.CompositionTarget.TransformToDevice
                if ($m.M11 -gt 0.1 -and $m.M22 -gt 0.1) {
                    return @{ X = [double]$m.M11; Y = [double]$m.M22 }
                }
            }
        } catch {}
    }
    try {
        $g = [System.Drawing.Graphics]::FromHwnd([IntPtr]::Zero)
        try {
            $sx = if ($g.DpiX -gt 0) { [double]$g.DpiX / 96.0 } else { 1.0 }
            $sy = if ($g.DpiY -gt 0) { [double]$g.DpiY / 96.0 } else { 1.0 }
            return @{ X = $sx; Y = $sy }
        } finally {
            $g.Dispose()
        }
    } catch {
        return @{ X = 1.0; Y = 1.0 }
    }
}

function Convert-ScreenToWorkAreaDip([System.Windows.Forms.Screen]$Screen, $Scale) {
    $wa = $Screen.WorkingArea
    $sx = [double]$Scale.X
    $sy = [double]$Scale.Y
    $left = [double]$wa.Left / $sx
    $top = [double]$wa.Top / $sy
    $width = [double]$wa.Width / $sx
    $height = [double]$wa.Height / $sy
    return [PSCustomObject]@{
        DeviceName = $Screen.DeviceName
        Primary    = [bool]$Screen.Primary
        Left       = $left
        Top        = $top
        Width      = $width
        Height     = $height
        Right      = $left + $width
        Bottom     = $top + $height
    }
}

function Get-AllScreenWorkAreasDip($Visual = $null) {
    $scale = Get-DpiScale $Visual
    $list = @()
    foreach ($scr in [System.Windows.Forms.Screen]::AllScreens) {
        $list += (Convert-ScreenToWorkAreaDip $scr $scale)
    }
    if ($list.Count -eq 0) {
        $wa = [System.Windows.SystemParameters]::WorkArea
        $list += [PSCustomObject]@{
            DeviceName = "PRIMARY"
            Primary    = $true
            Left       = [double]$wa.Left
            Top        = [double]$wa.Top
            Width      = [double]$wa.Width
            Height     = [double]$wa.Height
            Right      = [double]$wa.Right
            Bottom     = [double]$wa.Bottom
        }
    }
    return ,$list
}

function Get-PrimaryWorkAreaDip($Visual = $null) {
    $screens = Get-AllScreenWorkAreasDip $Visual
    $pri = $screens | Where-Object { $_.Primary } | Select-Object -First 1
    if ($pri) { return $pri }
    return $screens[0]
}

function Get-WorkAreaForPointDip([double]$DipX, [double]$DipY, $Visual = $null) {
    $scale = Get-DpiScale $Visual
    $px = [int][math]::Round($DipX * $scale.X)
    $py = [int][math]::Round($DipY * $scale.Y)
    try {
        $scr = [System.Windows.Forms.Screen]::FromPoint((New-Object System.Drawing.Point($px, $py)))
        if ($scr) { return (Convert-ScreenToWorkAreaDip $scr $scale) }
    } catch {}
    return (Get-PrimaryWorkAreaDip $Visual)
}

function Get-WorkAreaForWindowDip($Win, [double]$FallbackW = 192.0, [double]$FallbackH = 112.0) {
    if (-not $Win) { return (Get-PrimaryWorkAreaDip $null) }
    $w = if ($Win.ActualWidth -gt 0) { [double]$Win.ActualWidth } elseif (-not [double]::IsNaN($Win.Width) -and $Win.Width -gt 0) { [double]$Win.Width } else { $FallbackW }
    $h = if ($Win.ActualHeight -gt 0) { [double]$Win.ActualHeight } elseif (-not [double]::IsNaN($Win.Height) -and $Win.Height -gt 0) { [double]$Win.Height } else { $FallbackH }
    $cx = [double]$Win.Left + ($w / 2.0)
    $cy = [double]$Win.Top + ($h / 2.0)
    return (Get-WorkAreaForPointDip $cx $cy $Win)
}

function Get-WorkAreaForCursorDip($Visual = $null) {
    $pt = New-Object DeskCatWin32+POINT
    if ([DeskCatWin32]::GetCursorPos([ref]$pt)) {
        $scale = Get-DpiScale $Visual
        try {
            $scr = [System.Windows.Forms.Screen]::FromPoint((New-Object System.Drawing.Point($pt.X, $pt.Y)))
            if ($scr) { return (Convert-ScreenToWorkAreaDip $scr $scale) }
        } catch {}
    }
    return (Get-PrimaryWorkAreaDip $Visual)
}

function Test-RectVisibleOnAnyScreenDip([double]$X, [double]$Y, [double]$W, [double]$H, $Screens) {
    $minOverlapW = [math]::Min(48.0, [math]::Max(16.0, $W * 0.25))
    $minOverlapH = [math]::Min(36.0, [math]::Max(16.0, $H * 0.25))
    foreach ($wa in $Screens) {
        $ow = [math]::Min($X + $W, $wa.Right) - [math]::Max($X, $wa.Left)
        $oh = [math]::Min($Y + $H, $wa.Bottom) - [math]::Max($Y, $wa.Top)
        if ($ow -ge $minOverlapW -and $oh -ge $minOverlapH) {
            return $true
        }
    }
    return $false
}

function Clamp-RectToWorkAreaDip([double]$X, [double]$Y, [double]$W, [double]$H, $Wa, [double]$Margin = 0.0) {
    $effW = [math]::Min($W, [math]::Max(1.0, $Wa.Width - ($Margin * 2.0)))
    $effH = [math]::Min($H, [math]::Max(1.0, $Wa.Height - ($Margin * 2.0)))
    $minX = $Wa.Left + $Margin
    $maxX = [math]::Max($minX, $Wa.Right - $effW - $Margin)
    $minY = $Wa.Top + $Margin
    $maxY = [math]::Max($minY, $Wa.Bottom - $effH - $Margin)
    $nx = [math]::Max($minX, [math]::Min($X, $maxX))
    $ny = [math]::Max($minY, [math]::Min($Y, $maxY))
    return @{ X = [math]::Round($nx); Y = [math]::Round($ny); W = [math]::Round($effW); H = [math]::Round($effH) }
}

function Compute-PanelRectInWorkAreaDip([string]$Mode, $Wa, [double]$PanelW, [double]$PanelH, [double]$Margin = 12.0) {
    $effW = [math]::Max(320.0, [math]::Min($PanelW, [math]::Max(320.0, $Wa.Width - ($Margin * 2.0))))
    $effH = [math]::Max(320.0, [math]::Min($PanelH, [math]::Max(320.0, $Wa.Height - ($Margin * 2.0))))
    switch ($Mode) {
        "top_left"     { $rawX = $Wa.Left + $Margin;                  $rawY = $Wa.Top + $Margin }
        "bottom_left"  { $rawX = $Wa.Left + $Margin;                  $rawY = $Wa.Bottom - $effH - $Margin }
        "top_right"    { $rawX = $Wa.Right - $effW - $Margin;         $rawY = $Wa.Top + $Margin }
        "bottom_right" { $rawX = $Wa.Right - $effW - $Margin;         $rawY = $Wa.Bottom - $effH - $Margin }
        "center"       { $rawX = $Wa.Left + ($Wa.Width - $effW) / 2;  $rawY = $Wa.Top + ($Wa.Height - $effH) / 2 }
        default        { $rawX = $Wa.Right - $effW - $Margin;         $rawY = $Wa.Top + $Margin }
    }
    return (Clamp-RectToWorkAreaDip $rawX $rawY $effW $effH $Wa $Margin)
}

function Compute-PanelRectNearHudDip($Wa, [double]$HudLeft, [double]$HudTop, [double]$HudW, [double]$HudH, [double]$PanelW, [double]$PanelH, [double]$Gap = 8.0, [double]$Margin = 8.0) {
    $effW = [math]::Max(320.0, [math]::Min($PanelW, [math]::Max(320.0, $Wa.Width - ($Margin * 2.0))))
    $effH = [math]::Max(320.0, [math]::Min($PanelH, [math]::Max(320.0, $Wa.Height - ($Margin * 2.0))))
    $minX = $Wa.Left + $Margin
    $maxX = [math]::Max($minX, $Wa.Right - $effW - $Margin)
    $minY = $Wa.Top + $Margin
    $maxY = [math]::Max($minY, $Wa.Bottom - $effH - $Margin)

    $hudCx = $HudLeft + ($HudW / 2.0)
    $waCx = $Wa.Left + ($Wa.Width / 2.0)
    $alignedX = if ($hudCx -lt $waCx) { $HudLeft } else { $HudLeft + $HudW - $effW }
    $clampedX = [math]::Max($minX, [math]::Min($alignedX, $maxX))

    $spaceBelow = $Wa.Bottom - ($HudTop + $HudH + $Gap)
    $spaceAbove = ($HudTop - $Gap) - $Wa.Top
    $fitsBelow = ($spaceBelow -ge $effH)
    $fitsAbove = ($spaceAbove -ge $effH)
    $hudCy = $HudTop + ($HudH / 2.0)
    $waCy = $Wa.Top + ($Wa.Height / 2.0)

    if ($fitsBelow -and (-not $fitsAbove -or $hudCy -lt $waCy)) {
        $y = [math]::Max($minY, [math]::Min($HudTop + $HudH + $Gap, $maxY))
        return @{ X = [math]::Round($clampedX); Y = [math]::Round($y); W = [math]::Round($effW); H = [math]::Round($effH) }
    }
    if ($fitsAbove) {
        $y = [math]::Max($minY, [math]::Min($HudTop - $Gap - $effH, $maxY))
        return @{ X = [math]::Round($clampedX); Y = [math]::Round($y); W = [math]::Round($effW); H = [math]::Round($effH) }
    }

    # Neither below nor above fits: place beside HUD on the roomier side
    $spaceRight = $Wa.Right - ($HudLeft + $HudW + $Gap)
    $spaceLeft = ($HudLeft - $Gap) - $Wa.Left
    $sideY = [math]::Max($minY, [math]::Min($HudTop, $maxY))
    if ($spaceRight -ge $effW -and ($spaceRight -ge $spaceLeft -or $hudCx -lt $waCx)) {
        $sx = [math]::Max($minX, [math]::Min($HudLeft + $HudW + $Gap, $maxX))
        return @{ X = [math]::Round($sx); Y = [math]::Round($sideY); W = [math]::Round($effW); H = [math]::Round($effH) }
    }
    if ($spaceLeft -ge $effW) {
        $sx = [math]::Max($minX, [math]::Min($HudLeft - $Gap - $effW, $maxX))
        return @{ X = [math]::Round($sx); Y = [math]::Round($sideY); W = [math]::Round($effW); H = [math]::Round($effH) }
    }

    $fallbackY = if ($spaceAbove -ge $spaceBelow) {
        [math]::Max($minY, [math]::Min($HudTop - $Gap - $effH, $maxY))
    } else {
        [math]::Max($minY, [math]::Min($HudTop + $HudH + $Gap, $maxY))
    }
    return @{ X = [math]::Round($clampedX); Y = [math]::Round($fallbackY); W = [math]::Round($effW); H = [math]::Round($effH) }
}

function Compute-ResizedPanelRectDip(
    [double]$StartX, [double]$StartY, [double]$StartW, [double]$StartH,
    [string]$Dir, [double]$Dx, [double]$Dy, $Wa,
    [double]$MinW = 320.0, [double]$MinH = 320.0, [double]$MaxW = 860.0, [double]$MaxH = 1600.0
) {
    $effMaxW = [math]::Max($MinW, [math]::Min($MaxW, $Wa.Width - 16.0))
    $effMaxH = [math]::Max($MinH, [math]::Min($MaxH, $Wa.Height - 16.0))

    $left = $StartX
    $right = $StartX + $StartW
    $top = $StartY
    $bottom = $StartY + $StartH

    $newX = $StartX
    $newY = $StartY
    $newW = $StartW
    $newH = $StartH

    $d = if ($Dir) { $Dir } else { "SouthEast" }

    if ($d -match "East") {
        $capW = [math]::Max($MinW, [math]::Min($effMaxW, $Wa.Right - $left))
        $newW = [math]::Max($MinW, [math]::Min($capW, $StartW + $Dx))
        $newX = $left
    } elseif ($d -match "West") {
        $capW = [math]::Max($MinW, [math]::Min($effMaxW, $right - $Wa.Left))
        $newW = [math]::Max($MinW, [math]::Min($capW, $StartW - $Dx))
        $newX = $right - $newW
    }

    if ($d -match "South") {
        $capH = [math]::Max($MinH, [math]::Min($effMaxH, $Wa.Bottom - $top))
        $newH = [math]::Max($MinH, [math]::Min($capH, $StartH + $Dy))
        $newY = $top
    } elseif ($d -match "North") {
        $capH = [math]::Max($MinH, [math]::Min($effMaxH, $bottom - $Wa.Top))
        $newH = [math]::Max($MinH, [math]::Min($capH, $StartH - $Dy))
        $newY = $bottom - $newH
    }

    return @{
        X = [math]::Round($newX)
        Y = [math]::Round($newY)
        W = [math]::Round($newW)
        H = [math]::Round($newH)
    }
}

function Get-InitialPosition {
    $screens = Get-AllScreenWorkAreasDip $null
    $pri = Get-PrimaryWorkAreaDip $null
    $x = $pri.Right - 210.0
    $y = $pri.Top + 16.0
    if (Test-Path $posPath) {
        try {
            $p = Get-Content $posPath -Raw | ConvertFrom-Json
            if ($null -ne $p.x -and $null -ne $p.y) { $x = [double]$p.x; $y = [double]$p.y }
        } catch {}
    } elseif (Test-Path $settingsPath) {
        try {
            $s = Get-Content $settingsPath -Raw | ConvertFrom-Json
            if ($null -ne $s.petX -and $null -ne $s.petY) {
                $scale = Get-DpiScale $null
                $x = [double]$s.petX / $scale.X
                $y = [double]$s.petY / $scale.Y
            }
        } catch {}
    }
    if (-not (Test-RectVisibleOnAnyScreenDip $x $y 192.0 112.0 $screens)) {
        $wa = Get-WorkAreaForPointDip $x $y $null
        $clamped = Clamp-RectToWorkAreaDip $x $y 192.0 112.0 $wa 8.0
        $x = $clamped.X
        $y = $clamped.Y
    }
    return @{ X = [math]::Round($x); Y = [math]::Round($y) }
}

function Save-HudPosition([double]$X, [double]$Y) {
    try {
        New-Item -ItemType Directory -Force -Path $appDataDir | Out-Null
        @{ x = [math]::Round($X); y = [math]::Round($Y) } | ConvertTo-Json | Set-Content -Path $posPath -Encoding UTF8
    } catch {}
}

function Load-PanelGeom {
    if (Test-Path $panelGeomPath) {
        try { return (Get-Content $panelGeomPath -Raw | ConvertFrom-Json) } catch {}
    }
    if (Test-Path $settingsPath) {
        try {
            $s = Get-Content $settingsPath -Raw | ConvertFrom-Json
            $scale = Get-DpiScale $null
            $px = if ($null -ne $s.panelX) { [double]$s.panelX / $scale.X } else { $null }
            $py = if ($null -ne $s.panelY) { [double]$s.panelY / $scale.Y } else { $null }
            return @{ x = $px; y = $py; w = $s.panelWidth; h = $s.panelHeight }
        } catch {}
    }
    return $null
}

function Save-PanelGeom([double]$X, [double]$Y, [double]$W, [double]$H) {
    if ($script:suppressPanelGeomSave) { return }
    try {
        New-Item -ItemType Directory -Force -Path $appDataDir | Out-Null
        @{ x = [math]::Round($X); y = [math]::Round($Y); w = [math]::Round($W); h = [math]::Round($H) } | ConvertTo-Json | Set-Content -Path $panelGeomPath -Encoding UTF8
    } catch {}
}

if (-not ($RenderPreviewPng -and $PreviewFixture)) { [void](Ensure-WebServer) }

# ---- Build Floating HUD Window (SizeToContent = WidthAndHeight so vertical/horizontal & petSize scale seamlessly)
[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="T3 DeskCat HUD"
        SizeToContent="WidthAndHeight"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        UseLayoutRounding="True"
        SnapsToDevicePixels="True">
    <Border x:Name="Card"
            Margin="4"
            Padding="10,8,10,9"
            CornerRadius="11"
            Background="#EB14171F"
            BorderBrush="#2EFFFFFF"
            BorderThickness="1"
            Cursor="Hand">
        <Border.Effect>
            <DropShadowEffect Color="#000000" BlurRadius="10" ShadowDepth="2" Opacity="0.45"/>
        </Border.Effect>
        <StackPanel x:Name="RowsPanel" Orientation="Vertical"/>
    </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$window = [Windows.Markup.XamlReader]::Load($reader)
$card = $window.FindName("Card")
$rowsPanel = $window.FindName("RowsPanel")

$pos = Get-InitialPosition
$window.Left = $pos.X
$window.Top = $pos.Y

$script:appClosing = $false
$script:locked = $false
$script:panelPinned = $false
$script:panelPosition = "pet"
$script:panelOpacity = 100
$script:isDark = $true
$script:baseHudOpacity = 1.0
$script:petIdleFade = $false
$script:petSnapEdge = $false
$script:hoveringHud = $false
$script:dragStartPx = $null
$script:dragOrigin = $null
$script:didDrag = $false
$script:suppressPanelGeomSave = $false
$script:lastPanelToggleUtc = [DateTime]::MinValue
$script:lastInteractionEndUtc = [DateTime]::MinValue
$script:panelInteraction = $null
$script:panelInteractTimer = $null
$script:lastResizeMsgDir = $null
$script:panelWin = $null
$script:webView = $null
$script:wv2InitStarted = $false
$script:registeredHotkey = $null
$script:registeredDrawerHotkey = $null
$script:privacyShieldActive = $false
$script:hudHwnd = [IntPtr]::Zero
$script:trayIcon = $null
$script:HOTKEY_ID = 0x4443
$script:HOTKEY_DRAWER_ID = 0x4444

$initGeom = Load-PanelGeom
$script:panelW = if ($initGeom -and $initGeom.w -ge 320 -and $initGeom.w -le 860) { [double]$initGeom.w } else { 390.0 }
$script:panelH = if ($initGeom -and $initGeom.h -ge 320 -and $initGeom.h -le 1600) { [double]$initGeom.h } else { 666.0 }

function Apply-HudOpacity {
    $op = $script:baseHudOpacity
    if ($script:petIdleFade -and -not $script:hoveringHud) {
        $op = [math]::Min($op, 0.35)
    }
    $window.Opacity = [math]::Max(0.2, [math]::Min(1.0, $op))
}

$window.Add_MouseEnter({ $script:hoveringHud = $true; Apply-HudOpacity })
$window.Add_MouseLeave({ $script:hoveringHud = $false; Apply-HudOpacity })

function Sync-GlobalHotkey([string]$Combo, [string]$DrawerCombo = "Alt+O") {
    if ($isTestMode -or $script:hudHwnd -eq [IntPtr]::Zero) { return }
    $norm = if ($Combo) { $Combo.Trim() } else { "" }
    if ($norm -ne $script:registeredHotkey) {
        [void][DeskCatWin32]::UnregisterHotKey($script:hudHwnd, $script:HOTKEY_ID)
        $script:registeredHotkey = $norm
        if (-not $norm) {
            try { [void](Invoke-DeskCatApi "report_hotkey_status" @{ error = $null }) } catch {}
        } else {
            $parsed = Parse-Hotkey $norm
            if (-not $parsed) {
                try { [void](Invoke-DeskCatApi "report_hotkey_status" @{ error = "不支援的快捷鍵格式：$norm" }) } catch {}
            } else {
                $ok = [DeskCatWin32]::RegisterHotKey($script:hudHwnd, $script:HOTKEY_ID, $parsed.Mods, $parsed.Vk)
                $errMsg = if ($ok) { $null } else { "快捷鍵 $norm 已被其他程式佔用，請換一組" }
                try { [void](Invoke-DeskCatApi "report_hotkey_status" @{ error = $errMsg }) } catch {}
            }
        }
    }
    $dNorm = if ($null -ne $DrawerCombo) { $DrawerCombo.Trim() } else { "Alt+O" }
    if ($dNorm -ne $script:registeredDrawerHotkey) {
        [void][DeskCatWin32]::UnregisterHotKey($script:hudHwnd, $script:HOTKEY_DRAWER_ID)
        $script:registeredDrawerHotkey = $dNorm
        if ($dNorm -and ($dNorm -ine $norm)) {
            $dParsed = Parse-Hotkey $dNorm
            if (-not $dParsed) {
                try { [void](Invoke-DeskCatApi "report_hotkey_status" @{ error = "不支援的戰情抽屜快捷鍵格式：$dNorm" }) } catch {}
            } else {
                $dOk = [DeskCatWin32]::RegisterHotKey($script:hudHwnd, $script:HOTKEY_DRAWER_ID, $dParsed.Mods, $dParsed.Vk)
                if (-not $dOk) {
                    try { [void](Invoke-DeskCatApi "report_hotkey_status" @{ error = "戰情抽屜快捷鍵 $dNorm 已被其他程式佔用" }) } catch {}
                }
            }
        }
    }
}

function Apply-PanelVisuals {
    if (-not $script:panelWin) { return }
    $pal = if ($script:isDark) { $palDark } else { $palLight }
    $script:panelWin.Background = $pal.PanelBg
    $script:panelWin.BorderBrush = $pal.PanelBd
    # Keep text legible while making panelOpacity slider meaningfully adjust translucency (0.78..1.0)
    $script:panelWin.Opacity = [math]::Max(0.78, [math]::Min(1.0, 0.78 + 0.22 * ($script:panelOpacity / 100.0)))
    if ($script:webView) { $script:webView.DefaultBackgroundColor = $pal.WvBg }
    $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($script:panelWin)).Handle
    if ($hwnd -ne [IntPtr]::Zero) { [DeskCatWin32]::ApplyWindowChrome($hwnd, $script:isDark) }
}

function Ensure-PopupPanel {
    if ($null -ne $script:panelWin) { return $true }
    if (-not $script:wv2Loaded) { return $false }

    $pw = New-Object System.Windows.Window
    $pw.Title = "T3 DeskCat Panel"
    $pw.Width = $script:panelW
    $pw.Height = $script:panelH
    $pw.MinWidth = 320
    $pw.MinHeight = 320
    $pw.MaxWidth = 860
    $pw.MaxHeight = 1600
    $pw.WindowStyle = [System.Windows.WindowStyle]::None
    $pw.ResizeMode = [System.Windows.ResizeMode]::NoResize
    $pw.Topmost = $true
    $pw.ShowInTaskbar = $false
    $pw.BorderThickness = New-Object System.Windows.Thickness(1)
    $pw.UseLayoutRounding = $true
    $pw.SnapsToDevicePixels = $true

    # Zero-chrome eliminates the 6px DWM top bar while keeping clean rounded corners
    $chrome = New-Object System.Windows.Shell.WindowChrome
    $chrome.CaptionHeight = 0
    $chrome.GlassFrameThickness = New-Object System.Windows.Thickness(0)
    $chrome.ResizeBorderThickness = New-Object System.Windows.Thickness(0)
    $chrome.CornerRadius = New-Object System.Windows.CornerRadius(12)
    [System.Windows.Shell.WindowChrome]::SetWindowChrome($pw, $chrome)

    $wv = New-Object Microsoft.Web.WebView2.Wpf.WebView2
    $pw.Content = $wv

    $pw.Add_SourceInitialized({
        param($s, $e)
        $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($s)).Handle
        [DeskCatWin32]::ApplyWindowChrome($hwnd, $script:isDark)
    })

    $pw.Add_LocationChanged({
        param($s, $e)
        if (-not $script:suppressPanelGeomSave -and $s.IsVisible -and $s.Left -gt -30000 -and $s.Top -gt -30000) {
            Save-PanelGeom $s.Left $s.Top $s.Width $s.Height
        }
    })

    $pw.Add_SizeChanged({
        param($s, $e)
        if (-not $script:suppressPanelGeomSave -and $s.IsVisible -and $s.Width -ge 320 -and $s.Height -ge 320) {
            $script:panelW = $s.Width
            $script:panelH = $s.Height
            Save-PanelGeom $s.Left $s.Top $s.Width $s.Height
        }
    })

    $pw.Add_KeyDown({
        param($s, $e)
        if ($e.Key -eq [System.Windows.Input.Key]::Escape) { $s.Hide() }
    })

    $pw.Add_Deactivated({
        param($s, $e)
        if ($script:panelPinned -or $null -ne $script:panelInteraction) { return }
        $elapsedMs = ([DateTime]::UtcNow - $script:lastPanelToggleUtc).TotalMilliseconds
        if ($elapsedMs -lt 320) { return }
        $afterInteractMs = ([DateTime]::UtcNow - $script:lastInteractionEndUtc).TotalMilliseconds
        if ($afterInteractMs -lt 250) { return }
        if ($s.IsVisible) { $s.Hide() }
    })

    $pw.Add_Closing({
        param($s, $e)
        if (-not $script:appClosing) {
            $e.Cancel = $true
            Stop-PanelInteraction $false
            $s.Hide()
        }
    })

    $script:panelWin = $pw
    $script:webView = $wv
    Apply-PanelVisuals
    return $true
}

function Stop-PanelInteraction([bool]$Persist = $true) {
    if ($script:panelInteractTimer) {
        try { $script:panelInteractTimer.Stop() } catch {}
    }
    $inter = $script:panelInteraction
    $script:panelInteraction = $null
    if ($null -eq $inter) { return }
    $script:lastInteractionEndUtc = [DateTime]::UtcNow

    $pw = $script:panelWin
    if (-not $pw) {
        $script:suppressPanelGeomSave = $false
        return
    }
    try {
        if ($inter.Mode -eq "drag" -and $pw.IsVisible) {
            $curW = if ($pw.Width -ge 320) { [double]$pw.Width } else { $script:panelW }
            $curH = if ($pw.Height -ge 320) { [double]$pw.Height } else { $script:panelH }
            $wa = Get-WorkAreaForWindowDip $pw $curW $curH
            $clamped = Clamp-RectToWorkAreaDip $pw.Left $pw.Top $curW $curH $wa 0.0
            $pw.Left = $clamped.X
            $pw.Top = $clamped.Y
        }
        if ($pw.Width -ge 320) { $script:panelW = [double]$pw.Width }
        if ($pw.Height -ge 320) { $script:panelH = [double]$pw.Height }
    } finally {
        $script:suppressPanelGeomSave = $false
    }

    if ($Persist -and $pw.Left -gt -30000 -and $pw.Top -gt -30000) {
        Save-PanelGeom $pw.Left $pw.Top $script:panelW $script:panelH
        if ($inter.Mode -eq "resize") {
            $newW = [int][math]::Round($script:panelW)
            $newH = [int][math]::Round($script:panelH)
            if ($newW -ne [int][math]::Round($inter.StartW) -or $newH -ne [int][math]::Round($inter.StartH)) {
                try {
                    [void](Invoke-DeskCatApi "update_settings" @{
                        newSettings = @{ panelWidth = $newW; panelHeight = $newH }
                    })
                } catch {}
            }
        }
    }
}

function Start-PanelInteraction([string]$Mode, [string]$Dir = "SouthEast") {
    $pw = $script:panelWin
    if (-not $pw -or -not $pw.IsVisible) { return }
    Stop-PanelInteraction $false

    $pt = New-Object DeskCatWin32+POINT
    if (-not [DeskCatWin32]::GetCursorPos([ref]$pt)) { return }
    if (-not [DeskCatWin32]::IsLeftMouseDown()) { return }

    $curW = if ($pw.ActualWidth -ge 320) { [double]$pw.ActualWidth } elseif ($pw.Width -ge 320) { [double]$pw.Width } else { $script:panelW }
    $curH = if ($pw.ActualHeight -ge 320) { [double]$pw.ActualHeight } elseif ($pw.Height -ge 320) { [double]$pw.Height } else { $script:panelH }
    $scale = Get-DpiScale $pw
    $wa = Get-WorkAreaForWindowDip $pw $curW $curH

    $script:suppressPanelGeomSave = $true
    $script:panelInteraction = @{
        Mode     = $Mode
        Dir      = if ($Dir) { $Dir } else { "SouthEast" }
        StartPxX = [double]$pt.X
        StartPxY = [double]$pt.Y
        StartX   = [double]$pw.Left
        StartY   = [double]$pw.Top
        StartW   = $curW
        StartH   = $curH
        ScaleX   = [double]$scale.X
        ScaleY   = [double]$scale.Y
        WorkArea = $wa
    }

    if ($null -eq $script:panelInteractTimer) {
        $t = New-Object System.Windows.Threading.DispatcherTimer
        $t.Interval = [TimeSpan]::FromMilliseconds(16)
        $t.Add_Tick({
            $inter = $script:panelInteraction
            $win = $script:panelWin
            if ($null -eq $inter -or $null -eq $win -or -not $win.IsVisible) {
                Stop-PanelInteraction $false
                return
            }
            if (-not [DeskCatWin32]::IsLeftMouseDown()) {
                Stop-PanelInteraction $true
                return
            }
            $curPt = New-Object DeskCatWin32+POINT
            if (-not [DeskCatWin32]::GetCursorPos([ref]$curPt)) { return }
            $dx = ([double]$curPt.X - $inter.StartPxX) / $inter.ScaleX
            $dy = ([double]$curPt.Y - $inter.StartPxY) / $inter.ScaleY
            if ($inter.Mode -eq "drag") {
                $win.Left = [math]::Round($inter.StartX + $dx)
                $win.Top = [math]::Round($inter.StartY + $dy)
            } elseif ($inter.Mode -eq "resize") {
                $r = Compute-ResizedPanelRectDip $inter.StartX $inter.StartY $inter.StartW $inter.StartH $inter.Dir $dx $dy $inter.WorkArea 320.0 320.0 860.0 1600.0
                if ([math]::Abs($win.Left - $r.X) -ge 1) { $win.Left = $r.X }
                if ([math]::Abs($win.Top - $r.Y) -ge 1) { $win.Top = $r.Y }
                if ([math]::Abs($win.Width - $r.W) -ge 1) { $win.Width = $r.W }
                if ([math]::Abs($win.Height - $r.H) -ge 1) { $win.Height = $r.H }
                $script:panelW = [double]$r.W
                $script:panelH = [double]$r.H
            }
        })
        $script:panelInteractTimer = $t
    }
    $script:panelInteractTimer.Start()
}

function Handle-HostWebMessage([string]$RawJson) {
    try { $msg = $RawJson | ConvertFrom-Json } catch { return }
    if (-not $msg -or -not $msg.type) { return }
    switch ([string]$msg.type) {
        "hide_panel" {
            Stop-PanelInteraction $false
            if ($script:panelWin -and $script:panelWin.IsVisible) { $script:panelWin.Hide() }
        }
        "set_panel_pinned" {
            $script:panelPinned = [bool]$msg.pinned
            if ($script:miPin) { $script:miPin.IsChecked = $script:panelPinned }
        }
        "settings_updated" {
            Refresh-Once
        }
        "start_drag" {
            Start-PanelInteraction "drag" ""
        }
        "start_resize" {
            $dir = if ($msg.dir) { [string]$msg.dir } else { "SouthEast" }
            $script:lastResizeMsgDir = $dir
            Start-PanelInteraction "resize" $dir
        }
        "end_interaction" {
            Stop-PanelInteraction $true
        }
        "open_cockpit" {
            $tab = if ($msg.tab) { [string]$msg.tab } else { "" }
            $pidStr = if ($msg.projectId) { [string]$msg.projectId } else { "" }
            $specStr = if ($msg.specId) { [string]$msg.specId } else { "" }
            $acStr = if ($msg.nextAc) { [string]$msg.nextAc } else { "" }
            Open-CockpitApp $tab $pidStr $specStr $acStr
        }
        "pet_privacy_shield" {
            $script:privacyShieldActive = [bool]$msg.active
            Refresh-Once
        }
    }
}

function Start-WebView2Init([scriptblock]$OnReady) {
    if ($script:wv2InitStarted -or -not $script:webView) { return }
    $script:wv2InitStarted = $true
    New-Item -ItemType Directory -Force -Path $wv2UserDataDir | Out-Null

    $script:wv2Stage = "env"
    $script:wv2EnvTask = [Microsoft.Web.WebView2.Core.CoreWebView2Environment]::CreateAsync($null, $wv2UserDataDir, $null)
    $script:wv2InitTask = $null
    $script:wv2OnReady = $OnReady

    $script:wv2PollTimer = New-Object System.Windows.Threading.DispatcherTimer
    $script:wv2PollTimer.Interval = [TimeSpan]::FromMilliseconds(40)
    $script:wv2PollTimer.Add_Tick({
        if ($script:wv2Stage -eq "env") {
            if (-not $script:wv2EnvTask.IsCompleted) { return }
            if ($script:wv2EnvTask.IsFaulted -or -not $script:wv2EnvTask.Result) {
                $script:wv2PollTimer.Stop()
                $err = if ($script:wv2EnvTask.Exception) { $script:wv2EnvTask.Exception.InnerException.Message } else { "env creation failed" }
                if ($script:wv2OnReady) { & $script:wv2OnReady $false $err }
                return
            }
            $script:wv2Stage = "core"
            $script:wv2InitTask = $script:webView.EnsureCoreWebView2Async($script:wv2EnvTask.Result)
            return
        }
        if ($script:wv2Stage -eq "core") {
            if (-not $script:wv2InitTask.IsCompleted) { return }
            $script:wv2PollTimer.Stop()
            if ($script:wv2InitTask.IsFaulted) {
                $err = if ($script:wv2InitTask.Exception) { $script:wv2InitTask.Exception.InnerException.Message } else { "EnsureCoreWebView2Async failed" }
                if ($script:wv2OnReady) { & $script:wv2OnReady $false $err }
                return
            }
            try { $script:webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = $false } catch { $script:lastWebMsgErr = "ctx:" + $_.Exception.Message }
            try { $script:webView.CoreWebView2.Settings.IsStatusBarEnabled = $false } catch { $script:lastWebMsgErr = "sb:" + $_.Exception.Message }
            try { $script:webView.CoreWebView2.Settings.AreDevToolsEnabled = $false } catch { $script:lastWebMsgErr = "dt:" + $_.Exception.Message }
            try { $script:webView.CoreWebView2.Settings.IsWebMessageEnabled = $true } catch { $script:lastWebMsgErr = "wm:" + $_.Exception.Message }
            try {
                $script:webView.Add_WebMessageReceived({
                    param($sender, $ev)
                    try {
                        $raw = $null
                        try { $raw = $ev.TryGetWebMessageAsString() } catch {}
                        if (-not $raw) {
                            try { $raw = $ev.WebMessageAsJson } catch {}
                        }
                        if ($raw) { Handle-HostWebMessage $raw }
                    } catch {
                        $script:lastWebMsgErr = "rx:" + $_.Exception.Message
                    }
                })
            } catch {
                $script:lastWebMsgErr = "add:" + $_.Exception.Message
            }
            $script:wv2Stage = "ready"
            if ($script:wv2OnReady) { & $script:wv2OnReady $true $null }
            $script:webView.Source = [Uri]$script:panelUrl
        }
    })
    $script:wv2PollTimer.Start()
}

function Ensure-HudOnScreen {
    $screens = Get-AllScreenWorkAreasDip $window
    $hudW = if ($window.ActualWidth -gt 0) { [double]$window.ActualWidth } elseif ($card.DesiredSize.Width -gt 0) { [double]$card.DesiredSize.Width } else { 192.0 }
    $hudH = if ($window.ActualHeight -gt 0) { [double]$window.ActualHeight } elseif ($card.DesiredSize.Height -gt 0) { [double]$card.DesiredSize.Height } else { 112.0 }
    if (-not (Test-RectVisibleOnAnyScreenDip $window.Left $window.Top $hudW $hudH $screens)) {
        $wa = Get-WorkAreaForPointDip ($window.Left + $hudW / 2.0) ($window.Top + $hudH / 2.0) $window
        $c = Clamp-RectToWorkAreaDip $window.Left $window.Top $hudW $hudH $wa 8.0
        $window.Left = $c.X
        $window.Top = $c.Y
        Save-HudPosition $window.Left $window.Top
    }
}

function Position-Panel {
    if (-not $script:panelWin) { return }
    $screens = Get-AllScreenWorkAreasDip $window
    $desiredW = if ($script:panelW -ge 320 -and $script:panelW -le 860) { [double]$script:panelW } else { 390.0 }
    $desiredH = if ($script:panelH -ge 320 -and $script:panelH -le 1600) { [double]$script:panelH } else { 666.0 }
    $mode = if ($script:panelPosition) { $script:panelPosition } else { "pet" }
    $hudVisible = [bool]$window.IsVisible

    $rect = $null
    if ($mode -eq "remember") {
        $g = Load-PanelGeom
        if ($g -and $null -ne $g.x -and $null -ne $g.y) {
            $gx = [double]$g.x
            $gy = [double]$g.y
            if (Test-RectVisibleOnAnyScreenDip $gx $gy $desiredW $desiredH $screens) {
                $wa = Get-WorkAreaForPointDip ($gx + $desiredW / 2.0) ($gy + [math]::Min($desiredH / 2.0, 120.0)) $window
                $rect = Clamp-RectToWorkAreaDip $gx $gy $desiredW $desiredH $wa 8.0
            }
        }
        if ($null -eq $rect) {
            $mode = if ($hudVisible) { "pet" } else { "bottom_right" }
        }
    }

    if ($null -eq $rect) {
        if ($mode -eq "pet" -and $hudVisible) {
            $hudW = if ($window.ActualWidth -gt 0) { [double]$window.ActualWidth } elseif ($card.DesiredSize.Width -gt 0) { [double]$card.DesiredSize.Width } else { 192.0 }
            $hudH = if ($window.ActualHeight -gt 0) { [double]$window.ActualHeight } elseif ($card.DesiredSize.Height -gt 0) { [double]$card.DesiredSize.Height } else { 112.0 }
            $wa = Get-WorkAreaForWindowDip $window $hudW $hudH
            $rect = Compute-PanelRectNearHudDip $wa $window.Left $window.Top $hudW $hudH $desiredW $desiredH 8.0 8.0
        } else {
            $targetMode = if ($mode -eq "pet") { "bottom_right" } else { $mode }
            $wa = if ($hudVisible) { Get-WorkAreaForWindowDip $window } else { Get-WorkAreaForCursorDip $window }
            $rect = Compute-PanelRectInWorkAreaDip $targetMode $wa $desiredW $desiredH 12.0
        }
    }

    $script:suppressPanelGeomSave = $true
    try {
        if ([math]::Abs($script:panelWin.Width - $rect.W) -ge 1) { $script:panelWin.Width = $rect.W }
        if ([math]::Abs($script:panelWin.Height - $rect.H) -ge 1) { $script:panelWin.Height = $rect.H }
        $script:panelWin.Left = [math]::Round($rect.X)
        $script:panelWin.Top = [math]::Round($rect.Y)
    } finally {
        $script:suppressPanelGeomSave = $false
    }
}

function Toggle-AdjacentPanel {
    if (-not (Ensure-PopupPanel)) {
        Open-InBrowser
        return
    }
    $script:lastPanelToggleUtc = [DateTime]::UtcNow
    if ($script:panelWin.IsVisible) {
        $script:panelWin.Hide()
        return
    }
    Position-Panel
    $script:panelWin.Show()
    # Re-verify position after Show() in case WPF adjusted bounds on first cross-monitor show
    Position-Panel
    [void]$script:panelWin.Activate()
    Start-WebView2Init $null
}

# ---- Multi-monitor geometry self-test mode
if ($SelfTestMultiMonitor) {
    $failures = New-Object System.Collections.Generic.List[string]
    function Assert-True([bool]$Cond, [string]$Msg) {
        if (-not $Cond) { $failures.Add($Msg) }
    }

    $realScreens = Get-AllScreenWorkAreasDip $null
    Write-Host "DETECTED_SCREENS=$($realScreens.Count)"
    foreach ($sc in $realScreens) {
        Write-Host ("  {0} Primary={1} WA=({2},{3},{4}x{5})" -f $sc.DeviceName, $sc.Primary, $sc.Left, $sc.Top, $sc.Width, $sc.Height)
    }

    # 1. Secondary monitor on right (e.g. DISPLAY2: 1920,4,1920x1032) - HUD at (3400, 332)
    $waPrimary = [PSCustomObject]@{ DeviceName = "M1"; Primary = $true;  Left = 0.0;     Top = 0.0;  Width = 1920.0; Height = 1032.0; Right = 1920.0; Bottom = 1032.0 }
    $waRight   = [PSCustomObject]@{ DeviceName = "M2"; Primary = $false; Left = 1920.0;  Top = 4.0;  Width = 1920.0; Height = 1032.0; Right = 3840.0; Bottom = 1036.0 }
    $waLeftNeg = [PSCustomObject]@{ DeviceName = "M0"; Primary = $false; Left = -1920.0; Top = 0.0;  Width = 1920.0; Height = 1032.0; Right = 0.0;    Bottom = 1032.0 }
    $waShort   = [PSCustomObject]@{ DeviceName = "M3"; Primary = $false; Left = 1920.0;  Top = 0.0;  Width = 1280.0; Height = 640.0;  Right = 3200.0; Bottom = 640.0 }

    $r1 = Compute-PanelRectNearHudDip $waRight 3400 332 192 112 390 666 8 8
    Assert-True ($r1.X -ge $waRight.Left -and ($r1.X + $r1.W) -le $waRight.Right) "RightMonitor: panel X ($($r1.X)) escaped right monitor"
    Assert-True ($r1.Y -ge $waRight.Top -and ($r1.Y + $r1.H) -le $waRight.Bottom) "RightMonitor: panel Y ($($r1.Y)) escaped right monitor"
    # Should not overlap HUD when placed beside it (HUD at 3400..3592, 332..444)
    $ovX = [math]::Min($r1.X + $r1.W, 3400 + 192) - [math]::Max($r1.X, 3400)
    $ovY = [math]::Min($r1.Y + $r1.H, 332 + 112) - [math]::Max($r1.Y, 332)
    Assert-True ($ovX -le 0 -or $ovY -le 0) "RightMonitor: panel overlapped HUD ($ovX x $ovY)"

    # 2. Secondary monitor on left with negative X (-1920..0)
    $r2 = Compute-PanelRectNearHudDip $waLeftNeg -1800 50 192 112 390 666 8 8
    Assert-True ($r2.X -ge $waLeftNeg.Left -and ($r2.X + $r2.W) -le $waLeftNeg.Right) "LeftNegMonitor: panel X ($($r2.X)) escaped negative monitor"
    Assert-True ($r2.Y -ge 162 -and ($r2.Y + $r2.H) -le $waLeftNeg.Bottom) "LeftNegMonitor: panel Y ($($r2.Y)) should open below HUD"

    # 3. Short secondary monitor (height 640 < panel 666) should auto-fit height
    $r3 = Compute-PanelRectNearHudDip $waShort 2800 20 192 112 390 666 8 8
    Assert-True ($r3.H -le ($waShort.Height - 16)) "ShortMonitor: panel H ($($r3.H)) not clamped to work area height"
    Assert-True ($r3.Y -ge $waShort.Top -and ($r3.Y + $r3.H) -le $waShort.Bottom) "ShortMonitor: panel escaped bottom"

    # 4. Corner presets on secondary monitor stay on secondary monitor
    foreach ($preset in @("top_left", "top_right", "bottom_left", "bottom_right", "center")) {
        $rp = Compute-PanelRectInWorkAreaDip $preset $waRight 390 666 12
        Assert-True ($rp.X -ge $waRight.Left -and ($rp.X + $rp.W) -le $waRight.Right) "Preset($preset): X escaped M2"
        Assert-True ($rp.Y -ge $waRight.Top -and ($rp.Y + $rp.H) -le $waRight.Bottom) "Preset($preset): Y escaped M2"
    }

    # 5. Staggered dead-zone detection (M1 0..1032, M3 1920..3200 height 640 -> point (2500, 800) is in VirtualScreen bbox but NOT on any screen)
    $staggered = @($waPrimary, $waShort)
    Assert-True (-not (Test-RectVisibleOnAnyScreenDip 2500 800 192 112 $staggered)) "DeadZone: (2500,800) should not be visible"
    Assert-True (Test-RectVisibleOnAnyScreenDip 2500 200 192 112 $staggered) "VisibleZone: (2500,200) should be visible"

    # 6. 8-direction panel resize geometry & bounds clamping (including secondary monitor)
    $rsSE = Compute-ResizedPanelRectDip 2400 200 390 666 "SouthEast" 110 84 $waRight
    Assert-True ($rsSE.X -eq 2400 -and $rsSE.Y -eq 200 -and $rsSE.W -eq 500 -and $rsSE.H -eq 750) "Resize(SE): got ($($rsSE.X),$($rsSE.Y),$($rsSE.W)x$($rsSE.H))"

    # NorthWest shrink past minimum (320x320) must keep right/bottom edges anchored (no drift!)
    $rsNWMin = Compute-ResizedPanelRectDip 2400 200 390 666 "NorthWest" 250 500 $waRight
    Assert-True ($rsNWMin.W -eq 320 -and $rsNWMin.H -eq 320) "Resize(NW-min): expected 320x320 got $($rsNWMin.W)x$($rsNWMin.H)"
    Assert-True (($rsNWMin.X + $rsNWMin.W) -eq 2790 -and ($rsNWMin.Y + $rsNWMin.H) -eq 866) "Resize(NW-min): right/bottom anchor drifted ($($rsNWMin.X + $rsNWMin.W),$($rsNWMin.Y + $rsNWMin.H))"

    # East/West/North/South/NE/SW single-axis & diagonal checks
    $rsW = Compute-ResizedPanelRectDip 2400 200 390 666 "West" -90 40 $waRight
    Assert-True ($rsW.X -eq 2310 -and $rsW.W -eq 480 -and $rsW.Y -eq 200 -and $rsW.H -eq 666) "Resize(W): got ($($rsW.X),$($rsW.Y),$($rsW.W)x$($rsW.H))"
    $rsN = Compute-ResizedPanelRectDip 2400 200 390 666 "North" 30 -50 $waRight
    Assert-True ($rsN.Y -eq 150 -and $rsN.H -eq 716 -and $rsN.X -eq 2400 -and $rsN.W -eq 390) "Resize(N): got ($($rsN.X),$($rsN.Y),$($rsN.W)x$($rsN.H))"
    $rsNE = Compute-ResizedPanelRectDip 2400 200 390 666 "NorthEast" 60 -40 $waRight
    Assert-True ($rsNE.X -eq 2400 -and $rsNE.Y -eq 160 -and $rsNE.W -eq 450 -and $rsNE.H -eq 706) "Resize(NE): got ($($rsNE.X),$($rsNE.Y),$($rsNE.W)x$($rsNE.H))"
    $rsSW = Compute-ResizedPanelRectDip 2400 200 390 666 "SouthWest" -50 60 $waRight
    Assert-True ($rsSW.X -eq 2350 -and $rsSW.Y -eq 200 -and $rsSW.W -eq 440 -and $rsSW.H -eq 726) "Resize(SW): got ($($rsSW.X),$($rsSW.Y),$($rsSW.W)x$($rsSW.H))"

    # Clamp against work area edge & MaxWidth (860)
    $rsMax = Compute-ResizedPanelRectDip 3200 200 390 666 "SouthEast" 1200 1200 $waRight
    Assert-True (($rsMax.X + $rsMax.W) -le $waRight.Right -and ($rsMax.Y + $rsMax.H) -le $waRight.Bottom) "Resize(MaxClamp): escaped monitor ($($rsMax.X + $rsMax.W),$($rsMax.Y + $rsMax.H))"
    Assert-True ($rsMax.W -le 860) "Resize(MaxClamp): W ($($rsMax.W)) exceeded 860"

    # 7. Live check on real monitors of this machine
    if ($realScreens.Count -ge 2) {
        $sec = $realScreens | Where-Object { -not $_.Primary } | Select-Object -First 1
        $midX = $sec.Left + $sec.Width * 0.75
        $midY = $sec.Top + $sec.Height * 0.25
        $pickedWa = Get-WorkAreaForPointDip $midX $midY $null
        Assert-True ($pickedWa.DeviceName -eq $sec.DeviceName) "RealSecondary: Get-WorkAreaForPointDip returned $($pickedWa.DeviceName) instead of $($sec.DeviceName)"
        $rl = Compute-PanelRectNearHudDip $pickedWa $midX $midY 192 112 390 666 8 8
        Assert-True ($rl.X -ge $sec.Left -and ($rl.X + $rl.W) -le $sec.Right) "RealSecondary: panel X ($($rl.X)) escaped $($sec.DeviceName)"
        Assert-True ($rl.Y -ge $sec.Top -and ($rl.Y + $rl.H) -le $sec.Bottom) "RealSecondary: panel Y ($($rl.Y)) escaped $($sec.DeviceName)"
        Write-Host ("REAL_SECONDARY_CHECK=OK Device={0} Panel=({1},{2},{3}x{4})" -f $sec.DeviceName, $rl.X, $rl.Y, $rl.W, $rl.H)
    }

    if ($failures.Count -gt 0) {
        $failures | ForEach-Object { Write-Error "MULTIMON_FAIL: $_" }
        exit 1
    }
    Write-Host "SELFTEST_MULTIMONITOR=PASS"
    exit 0
}

# ---- Self-test mode
if ($SelfTestPanel) {
    if (-not $script:wv2Loaded) {
        Write-Error "Signed Microsoft.Web.WebView2.Wpf.dll not found."
        exit 1
    }
    $script:suppressPanelGeomSave = $true
    [void](Ensure-PopupPanel)
    $script:panelWin.Left = -32000
    $script:panelWin.Top = -32000
    $script:panelWin.Opacity = 0
    $script:testDone = $false
    $script:testResult = "TIMEOUT"
    $script:testScriptTask = $null
    $script:testProbeTimer = $null

    $script:panelWin.Add_Loaded({
        Start-WebView2Init {
            param($ok, $err)
            if (-not $ok) {
                $script:testResult = "INIT_ERR: $err"
                $script:appClosing = $true
                $script:panelWin.Close()
                return
            }
            $script:webView.CoreWebView2.Add_NavigationCompleted({
                param($sender, $navArgs)
                if (-not $navArgs.IsSuccess) {
                    $script:testResult = "NAV_OK=False STATUS=$($navArgs.WebErrorStatus) URL=$($sender.Source)"
                    $script:testDone = $true
                    $script:appClosing = $true
                    $script:panelWin.Close()
                    return
                }
                # Verify resize handles exist, are visible, and WebView2 postMessage reaches host
                $js = @'
(() => {
  const se = document.querySelector('.resize-se');
  const rect = se ? se.getBoundingClientRect() : null;
  const hasHost = Boolean(window.chrome && window.chrome.webview && window.chrome.webview.postMessage);
  if (hasHost) {
    window.chrome.webview.postMessage(JSON.stringify({ type: 'start_resize', dir: 'SouthEast' }));
    window.chrome.webview.postMessage(JSON.stringify({ type: 'end_interaction' }));
  }
  return JSON.stringify({
    hasHost,
    edgeCount: document.querySelectorAll('.resize-edge[data-resize]').length,
    seW: rect ? Math.round(rect.width) : 0,
    seH: rect ? Math.round(rect.height) : 0
  });
})()
'@
                $script:testNavSummary = "NAV_OK=True STATUS=$($navArgs.WebErrorStatus) URL=$($sender.Source)"
                $script:testScriptTask = $script:webView.CoreWebView2.ExecuteScriptAsync($js)
                $script:testWaitTicks = 0
                $script:testProbeTimer = New-Object System.Windows.Threading.DispatcherTimer
                $script:testProbeTimer.Interval = [TimeSpan]::FromMilliseconds(40)
                $script:testProbeTimer.Add_Tick({
                    if (-not $script:testScriptTask -or -not $script:testScriptTask.IsCompleted) { return }
                    $script:testWaitTicks++
                    if (-not $script:lastResizeMsgDir -and $script:testWaitTicks -lt 15) { return }
                    $script:testProbeTimer.Stop()
                    $raw = if ($script:testScriptTask.IsFaulted) { "SCRIPT_ERR" } else { [string]$script:testScriptTask.Result }
                    $script:testResult = "$($script:testNavSummary) PROBE=$raw HOST_RX_DIR=$($script:lastResizeMsgDir) ERR=$($script:lastWebMsgErr)"
                    $script:testDone = $true
                    $script:appClosing = $true
                    $script:panelWin.Close()
                })
                $script:testProbeTimer.Start()
            })
        }
    })

    $timeoutTimer = New-Object System.Windows.Threading.DispatcherTimer
    $timeoutTimer.Interval = [TimeSpan]::FromSeconds(14)
    $timeoutTimer.Add_Tick({ $timeoutTimer.Stop(); $script:appClosing = $true; $script:panelWin.Close() })
    $timeoutTimer.Start()
    [void]$script:panelWin.ShowDialog()
    if ($script:testProbeTimer) { try { $script:testProbeTimer.Stop() } catch {} }
    try {
        if ($wv2UserDataDir -like "*t3-deskcat-wv2-selftest-*" -and (Test-Path $wv2UserDataDir)) {
            Remove-Item -Path $wv2UserDataDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    } catch {}
    Write-Host "SELFTEST_PANEL: $script:testResult"
    $passed = $script:testDone -and $script:testResult.StartsWith("NAV_OK=True") -and ($script:lastResizeMsgDir -eq "SouthEast") -and ($script:testResult -match 'edgeCount\\":8') -and ([string]::IsNullOrEmpty($script:lastWebMsgErr))
    if (-not $passed) { exit 1 }
    exit 0
}

# ---- HUD Context Menu
$ctx = New-Object System.Windows.Controls.ContextMenu

$miCockpit = New-Object System.Windows.Controls.MenuItem
$miCockpit.Header = "開啟 OmniKit 指揮中心"
$miCockpit.Add_Click({ Open-CockpitApp })
[void]$ctx.Items.Add($miCockpit)

$miToggle = New-Object System.Windows.Controls.MenuItem
$miToggle.Header = "展開 / 收合戰情抽屜 (Alt+O)"
$miToggle.Add_Click({ Toggle-AdjacentPanel })
[void]$ctx.Items.Add($miToggle)

$script:miPin = New-Object System.Windows.Controls.MenuItem
$script:miPin.Header = "釘選面板"
$script:miPin.IsCheckable = $true
$script:miPin.Add_Click({
    $script:panelPinned = $script:miPin.IsChecked
    try { [void](Invoke-DeskCatApi "set_panel_pinned" @{ pinned = $script:panelPinned }) } catch {}
    if ($script:webView -and $script:webView.CoreWebView2) {
        try {
            $payload = (@{ type = "panel_pinned_changed"; pinned = $script:panelPinned } | ConvertTo-Json -Compress)
            $script:webView.CoreWebView2.PostWebMessageAsString($payload)
        } catch {}
    }
})
[void]$ctx.Items.Add($script:miPin)

$miBrowser = New-Object System.Windows.Controls.MenuItem
$miBrowser.Header = "瀏覽器開啟"
$miBrowser.Add_Click({ Open-InBrowser })
[void]$ctx.Items.Add($miBrowser)

[void]$ctx.Items.Add((New-Object System.Windows.Controls.Separator))

$miRefresh = New-Object System.Windows.Controls.MenuItem
$miRefresh.Header = "立即重新整理"
$miRefresh.Add_Click({
    try { [void](Invoke-DeskCatApi "refresh_now") } catch {}
    Refresh-Once
})
[void]$ctx.Items.Add($miRefresh)

$miLock = New-Object System.Windows.Controls.MenuItem
$miLock.Header = "鎖定浮動位置"
$miLock.IsCheckable = $true
$miLock.Add_Click({ $script:locked = $miLock.IsChecked })
[void]$ctx.Items.Add($miLock)

[void]$ctx.Items.Add((New-Object System.Windows.Controls.Separator))

$miQuit = New-Object System.Windows.Controls.MenuItem
$miQuit.Header = "結束 T3 DeskCat"
$miQuit.Add_Click({
    $script:appClosing = $true
    if ($script:panelWin) { try { $script:panelWin.Close() } catch {} }
    $window.Close()
})
[void]$ctx.Items.Add($miQuit)

$card.ContextMenu = $ctx

# ---- System Tray Icon (so showPet=false still gives instant access to panel & settings)
if (-not $isTestMode) {
    $ni = New-Object System.Windows.Forms.NotifyIcon
    if (Test-Path $iconPath) {
        $ni.Icon = New-Object System.Drawing.Icon($iconPath)
    } else {
        $ni.Icon = [System.Drawing.SystemIcons]::Application
    }
    $ni.Text = "T3 DeskCat"
    $trayMenu = New-Object System.Windows.Forms.ContextMenuStrip

    $tmCockpit = $trayMenu.Items.Add("開啟 OmniKit 指揮中心")
    $tmCockpit.Add_Click({ $window.Dispatcher.BeginInvoke([System.Action]{ Open-CockpitApp }) | Out-Null })

    $tmOpen = $trayMenu.Items.Add("展開 / 收合戰情抽屜 (Alt+O)")
    $tmOpen.Add_Click({ $window.Dispatcher.BeginInvoke([System.Action]{ Toggle-AdjacentPanel }) | Out-Null })

    $tmHud = $trayMenu.Items.Add("顯示 / 隱藏浮動卡片")
    $tmHud.Add_Click({
        $window.Dispatcher.BeginInvoke([System.Action]{
            $nextShow = -not $window.IsVisible
            if ($nextShow) { $window.Show() } else { $window.Hide() }
            try { [void](Invoke-DeskCatApi "update_settings" @{ newSettings = @{ showPet = $nextShow } }) } catch {}
        }) | Out-Null
    })

    $tmRef = $trayMenu.Items.Add("立即重新整理")
    $tmRef.Add_Click({
        $window.Dispatcher.BeginInvoke([System.Action]{
            try { [void](Invoke-DeskCatApi "refresh_now") } catch {}
            Refresh-Once
        }) | Out-Null
    })

    [void]$trayMenu.Items.Add("-")

    $tmExit = $trayMenu.Items.Add("結束 T3 DeskCat")
    $tmExit.Add_Click({
        $window.Dispatcher.BeginInvoke([System.Action]{
            $script:appClosing = $true
            if ($script:panelWin) { try { $script:panelWin.Close() } catch {} }
            $window.Close()
        }) | Out-Null
    })

    $ni.ContextMenuStrip = $trayMenu
    $ni.Add_MouseClick({
        param($s, $ev)
        if ($ev.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            $window.Dispatcher.BeginInvoke([System.Action]{ Toggle-AdjacentPanel }) | Out-Null
        }
    })
    $ni.Visible = $true
    $script:trayIcon = $ni
}

# ---- Drag vs Click handling (Win32 GetCursorPos + DPI scale for drift-free multi-monitor drag)
$card.Add_MouseLeftButtonDown({
    param($s, $e)
    $script:didDrag = $false
    $pt = New-Object DeskCatWin32+POINT
    if ([DeskCatWin32]::GetCursorPos([ref]$pt)) {
        $script:dragStartPx = @{ X = [double]$pt.X; Y = [double]$pt.Y }
    } else {
        $p = $window.PointToScreen($e.GetPosition($window))
        $script:dragStartPx = @{ X = [double]$p.X; Y = [double]$p.Y }
    }
    $script:dragOrigin = New-Object System.Windows.Point($window.Left, $window.Top)
    $card.CaptureMouse() | Out-Null
})

$card.Add_MouseMove({
    param($s, $e)
    if ($card.IsMouseCaptured -and -not $script:locked -and $null -ne $script:dragStartPx) {
        $pt = New-Object DeskCatWin32+POINT
        if ([DeskCatWin32]::GetCursorPos([ref]$pt)) {
            $curX = [double]$pt.X
            $curY = [double]$pt.Y
        } else {
            $p = $window.PointToScreen($e.GetPosition($window))
            $curX = [double]$p.X
            $curY = [double]$p.Y
        }
        $scale = Get-DpiScale $window
        $dx = ($curX - $script:dragStartPx.X) / $scale.X
        $dy = ($curY - $script:dragStartPx.Y) / $scale.Y
        if ([math]::Abs($dx) -ge 4 -or [math]::Abs($dy) -ge 4) { $script:didDrag = $true }
        if ($script:didDrag) {
            $window.Left = $script:dragOrigin.X + $dx
            $window.Top = $script:dragOrigin.Y + $dy
            if ($script:panelWin -and $script:panelWin.IsVisible -and $script:panelPosition -eq "pet") {
                Position-Panel
            }
        }
    }
})

$card.Add_MouseLeftButtonUp({
    param($s, $e)
    if ($card.IsMouseCaptured) { $card.ReleaseMouseCapture() }
    if ($script:didDrag) {
        $hudW = if ($window.ActualWidth -gt 0) { [double]$window.ActualWidth } else { 192.0 }
        $hudH = if ($window.ActualHeight -gt 0) { [double]$window.ActualHeight } else { 112.0 }
        $wa = Get-WorkAreaForWindowDip $window $hudW $hudH
        $nx = [double]$window.Left
        $ny = [double]$window.Top
        if ($script:petSnapEdge) {
            $snapTh = 28.0
            if ([math]::Abs($nx - $wa.Left) -lt $snapTh) { $nx = $wa.Left }
            elseif ([math]::Abs($wa.Right - ($nx + $hudW)) -lt $snapTh) { $nx = $wa.Right - $hudW }
            if ([math]::Abs($ny - $wa.Top) -lt $snapTh) { $ny = $wa.Top }
            elseif ([math]::Abs($wa.Bottom - ($ny + $hudH)) -lt $snapTh) { $ny = $wa.Bottom - $hudH }
        }
        $clamped = Clamp-RectToWorkAreaDip $nx $ny $hudW $hudH $wa 0.0
        $window.Left = $clamped.X
        $window.Top = $clamped.Y
        if ($script:panelWin -and $script:panelWin.IsVisible -and $script:panelPosition -eq "pet") {
            Position-Panel
        }
        Save-HudPosition $window.Left $window.Top
    } else {
        Toggle-AdjacentPanel
    }
    $script:dragStartPx = $null
    $script:didDrag = $false
})

function New-HudCell([string]$Provider, [string]$Name, [int]$DispPct, [int]$RemPct, [string]$SubText, [int]$WorkTh, [int]$SleepTh, [double]$Scale, [bool]$Horizontal, [bool]$IsFirst, [bool]$IsDark) {
    $pal = if ($IsDark) { $palDark } else { $palLight }
    $baseCellW = if ($Horizontal) { 126 } else { 164 }
    $cellW = [math]::Round($baseCellW * $Scale)
    $fontMain = [math]::Round(11.5 * $Scale, 1)
    $fontSub = [math]::Round(9.5 * $Scale, 1)

    $container = New-Object System.Windows.Controls.StackPanel
    $container.Orientation = "Vertical"
    $container.Width = $cellW
    if (-not $IsFirst) {
        if ($Horizontal) {
            $container.Margin = New-Object System.Windows.Thickness([math]::Round(10 * $Scale), 0, 0, 0)
        } else {
            $container.Margin = New-Object System.Windows.Thickness(0, [math]::Round(7 * $Scale), 0, 0)
        }
    }

    $top = New-Object System.Windows.Controls.DockPanel
    $top.LastChildFill = $true

    $pctText = New-Object System.Windows.Controls.TextBlock
    $pctText.Text = "$DispPct%"
    $pctText.FontFamily = New-Object System.Windows.Media.FontFamily("Segoe UI Semibold")
    $pctText.FontSize = $fontMain
    $pctText.Foreground = Get-ToneBrush $RemPct $WorkTh $SleepTh $IsDark
    $pctText.VerticalAlignment = "Center"
    [System.Windows.Controls.DockPanel]::SetDock($pctText, "Right")
    [void]$top.Children.Add($pctText)

    $leftStack = New-Object System.Windows.Controls.StackPanel
    $leftStack.Orientation = "Horizontal"
    $leftStack.VerticalAlignment = "Center"

    $dotSize = [math]::Max(6, [math]::Round(7 * $Scale))
    $dot = New-Object System.Windows.Shapes.Ellipse
    $dot.Width = $dotSize
    $dot.Height = $dotSize
    $dot.Fill = Get-ProviderBrush $Provider
    $dot.Margin = New-Object System.Windows.Thickness(0, 0, 5, 0)
    $dot.VerticalAlignment = "Center"
    [void]$leftStack.Children.Add($dot)

    $nameText = New-Object System.Windows.Controls.TextBlock
    $nameText.Text = $Name
    $nameText.FontFamily = New-Object System.Windows.Media.FontFamily("Segoe UI Semibold")
    $nameText.FontSize = $fontMain
    $nameText.Foreground = $pal.Text
    $nameText.TextTrimming = "CharacterEllipsis"
    $nameText.MaxWidth = [math]::Max(52, $cellW - [math]::Round(48 * $Scale))
    $nameText.VerticalAlignment = "Center"
    [void]$leftStack.Children.Add($nameText)

    [void]$top.Children.Add($leftStack)
    [void]$container.Children.Add($top)

    $barH = [math]::Max(3, [math]::Round(4 * $Scale))
    $barBg = New-Object System.Windows.Controls.Border
    $barBg.Height = $barH
    $barBg.CornerRadius = New-Object System.Windows.CornerRadius($barH / 2.0)
    $barBg.Background = $pal.Track
    $barBg.Margin = New-Object System.Windows.Thickness(0, 4, 0, 0)

    $clamped = [math]::Max(0, [math]::Min(100, $DispPct))
    $barFill = New-Object System.Windows.Controls.Border
    $barFill.Height = $barH
    $barFill.CornerRadius = New-Object System.Windows.CornerRadius($barH / 2.0)
    $barFill.Background = Get-ToneBrush $RemPct $WorkTh $SleepTh $IsDark
    $barFill.HorizontalAlignment = "Left"
    $barFill.Width = [math]::Round($cellW * ($clamped / 100.0))
    $barBg.Child = $barFill
    [void]$container.Children.Add($barBg)

    if ($SubText) {
        $sub = New-Object System.Windows.Controls.TextBlock
        $sub.Text = $SubText
        $sub.FontFamily = New-Object System.Windows.Media.FontFamily("Segoe UI")
        $sub.FontSize = $fontSub
        $sub.Foreground = $pal.Muted
        $sub.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
        $sub.TextTrimming = "CharacterEllipsis"
        [void]$container.Children.Add($sub)
    }

    return $container
}

function Update-HudView($data) {
    $rowsPanel.Children.Clear()
    if (-not $data) {
        $rowsPanel.Orientation = "Vertical"
        $card.Background = $palDark.Bg
        $card.BorderBrush = $palDark.Border
        $card.BorderThickness = New-Object System.Windows.Thickness(1)
        $card.Padding = New-Object System.Windows.Thickness(10, 8, 10, 9)
        $msg = New-Object System.Windows.Controls.TextBlock
        $msg.Text = "T3 DeskCat 連線中..."
        $msg.FontSize = 11.5
        $msg.Foreground = $palDark.Muted
        [void]$rowsPanel.Children.Add($msg)
        return
    }

    $s = $data.settings
    $isDark = Resolve-IsDark $s
    $darkChanged = ($isDark -ne $script:isDark)
    $script:isDark = $isDark
    $pal = if ($isDark) { $palDark } else { $palLight }

    $script:panelPinned = [bool]$s.panelPinned
    if ($script:miPin) { $script:miPin.IsChecked = $script:panelPinned }
    $prevPanelPos = $script:panelPosition
    $script:panelPosition = if ($s.panelPosition) { [string]$s.panelPosition } else { "pet" }
    $script:panelOpacity = if ($null -ne $s.panelOpacity) { [int]$s.panelOpacity } else { 100 }
    if ($null -ne $s.mobilePort) {
        try { Set-ServerPort ([int]$s.mobilePort) } catch {}
    }
    $script:baseHudOpacity = if ($s.petOpacity -ge 30 -and $s.petOpacity -le 100) { [double]$s.petOpacity / 100.0 } else { 1.0 }
    $script:petIdleFade = [bool]$s.petIdleFade
    $script:petSnapEdge = [bool]$s.petSnapEdge
    Apply-HudOpacity
    if ($darkChanged -or $script:panelWin) { Apply-PanelVisuals }
    if ($script:panelWin -and $script:panelWin.IsVisible -and $prevPanelPos -ne $script:panelPosition -and $null -eq $script:panelInteraction) {
        Position-Panel
    }

    # Sync global hotkey and showPet visibility
    $drawerHk = if ($null -ne $s.drawerHotkey) { [string]$s.drawerHotkey } else { "Alt+O" }
    Sync-GlobalHotkey ([string]$s.hotkey) $drawerHk
    if (-not $isTestMode -and $script:hudStarted) {
        $wantPet = ($s.showPet -ne $false)
        if ($wantPet -and -not $window.IsVisible) { $window.Show() }
        elseif (-not $wantPet -and $window.IsVisible) { $window.Hide() }
    }

    $remoteShield = ($null -ne $data.petPrivacyShield) -and ([bool]$data.petPrivacyShield)
    if (($script:privacyShieldActive -or $remoteShield) -and ($s.petPrivacyMask -ne $false)) {
        $rowsPanel.Orientation = "Vertical"
        $card.Background = $pal.Bg
        $card.BorderBrush = $pal.Border
        $card.BorderThickness = New-Object System.Windows.Thickness(1)
        $card.Padding = New-Object System.Windows.Thickness(12, 9, 12, 10)
        $shieldTitle = New-Object System.Windows.Controls.TextBlock
        $shieldTitle.Text = "貓爪隱私遮蔽中"
        $shieldTitle.FontFamily = New-Object System.Windows.Media.FontFamily("Segoe UI Semibold")
        $shieldTitle.FontSize = 11.5
        $shieldTitle.Foreground = $pal.Text
        [void]$rowsPanel.Children.Add($shieldTitle)
        $shieldSub = New-Object System.Windows.Controls.TextBlock
        $shieldSub.Text = "偵測到密碼輸入，已暫停觀測"
        $shieldSub.FontSize = 9.5
        $shieldSub.Foreground = $pal.Muted
        $shieldSub.Margin = New-Object System.Windows.Thickness(0, 2, 0, 0)
        [void]$rowsPanel.Children.Add($shieldSub)
        return
    }

    $petSize = if ($s.petSize -ge 48 -and $s.petSize -le 128) { [double]$s.petSize } else { 64.0 }
    $petTheme = if ($s.petTheme) { [string]$s.petTheme } else { "hud_gauge" }

    $card.ToolTip = if ($data.quotaDetails) { [string]$data.quotaDetails } else { [string]$data.quotaHint }
    # Custom image theme
    if ($petTheme -eq "custom") {
        $mood = [string]$data.mood
        $imgUrl = if ($mood -eq "sleeping" -and $s.customImageSleeping) { $s.customImageSleeping }
                  elseif ($mood -eq "sweating" -and $s.customImageSweating) { $s.customImageSweating }
                  else { $s.customImageWorking }
        $bmp = Convert-DataUrlToImage $imgUrl
        if ($bmp) {
            $card.Background = [System.Windows.Media.Brushes]::Transparent
            $card.BorderThickness = New-Object System.Windows.Thickness(0)
            $card.Padding = New-Object System.Windows.Thickness(0)
            $img = New-Object System.Windows.Controls.Image
            $img.Source = $bmp
            $img.Width = $petSize
            $img.Height = $petSize
            $img.Stretch = [System.Windows.Media.Stretch]::Uniform
            [void]$rowsPanel.Children.Add($img)
            return
        }
    }

    # Standard HUD gauge card
    $scale = [math]::Max(0.88, [math]::Min(1.22, 0.85 + ($petSize - 48.0) / 80.0 * 0.35))
    $horizontal = ($s.hudLayout -eq "horizontal") -and ($data.items.Count -ge 2)
    $rowsPanel.Orientation = "Vertical"
    $gauges = New-Object System.Windows.Controls.StackPanel
    $gauges.Orientation = if ($horizontal) { "Horizontal" } else { "Vertical" }
    $card.Background = $pal.Bg
    $card.BorderBrush = $pal.Border
    $card.BorderThickness = New-Object System.Windows.Thickness(1)
    $card.Padding = New-Object System.Windows.Thickness([math]::Round(10 * $scale), [math]::Round(8 * $scale), [math]::Round(10 * $scale), [math]::Round(9 * $scale))

    $workTh = if ($s.workingThreshold) { [int]$s.workingThreshold } else { 70 }
    $sleepTh = if ($s.sleepingThreshold) { [int]$s.sleepingThreshold } else { 20 }
    $showUsed = ($s.usageDisplay -eq "used")

    if ($data.quotaHint) {
        $hint = New-Object System.Windows.Controls.TextBlock
        $hint.Text = [string]$data.quotaHint
        $hint.FontSize = 11 * $scale
        $hint.Foreground = $pal.Muted
        $hint.TextWrapping = "NoWrap"
        $hint.TextTrimming = "CharacterEllipsis"
        $hint.MaxHeight = 32 * $scale
        $hint.MaxWidth = 250 * $scale
        $hint.Margin = New-Object System.Windows.Thickness(0, 0, 5, 4)
        [void]$rowsPanel.Children.Add($hint)
    }
    $items = @($data.items)
    if ($items.Count -eq 0) {
        if ($data.dispatchPause) { return } # The quota hint already explains why picks are paused.
        $msg = New-Object System.Windows.Controls.TextBlock
        $msg.Text = "尚無可用額度資料"
        $msg.FontSize = 11.5
        $msg.Foreground = $pal.Muted
        [void]$rowsPanel.Children.Add($msg)
        return
    }

    for ($i = 0; $i -lt $items.Count; $i++) {
        $it = $items[$i]
        $rem = [math]::Max(0, [math]::Min(100, [int]$it.effectiveRemaining))
        $dispPct = if ($showUsed) { 100 - $rem } else { $rem }
        $parts = @()
        foreach ($w in @($it.windows)) {
            $lbl = if ($w.label -eq "Wk") { "週" } else { $w.label }
            $wVal = if ($showUsed) { 100 - [int]$w.remainingPercent } else { [int]$w.remainingPercent }
            $parts += "$lbl $wVal%"
        }
        $sub = $parts -join " · "
        $cell = New-HudCell $it.provider $it.name $dispPct $rem $sub $workTh $sleepTh $scale $horizontal ($i -eq 0) $isDark
        # Color reflects remaining health even when showing used %
        [void]$gauges.Children.Add($cell)
    }

    if ($script:trayIcon) {
        $script:trayIcon.Text = "T3 DeskCat · 剩餘 $($data.overallScore)%"
    }
    [void]$rowsPanel.Children.Add($gauges)
    if (-not $isTestMode -and $script:hudStarted) {
        $window.Dispatcher.BeginInvoke([System.Windows.Threading.DispatcherPriority]::Loaded, [System.Action]{
            Ensure-HudOnScreen
            if ($script:panelWin -and $script:panelWin.IsVisible -and $script:panelPosition -eq "pet" -and $null -eq $script:panelInteraction) {
                Position-Panel
            }
        }) | Out-Null
    }
}

$script:lastServerRestart = [DateTime]::MinValue
$script:hudStarted = $false

function Refresh-Once {
    try {
        $data = Invoke-DeskCatApi "get_hud_data"
        Update-HudView $data
    } catch {
        if (-not (Test-PortOpen)) {
            $now = [DateTime]::UtcNow
            if (($now - $script:lastServerRestart).TotalSeconds -ge 30) {
                $script:lastServerRestart = $now
                if (Ensure-WebServer) {
                    try {
                        $data = Invoke-DeskCatApi "get_hud_data"
                        Update-HudView $data
                        return
                    } catch {}
                }
            }
        }
        Update-HudView $null
    }
}

# Register WM_HOTKEY hook once the HUD HWND exists
$window.Add_SourceInitialized({
    param($s, $e)
    $script:hudStarted = $true
    $script:hudHwnd = (New-Object System.Windows.Interop.WindowInteropHelper($s)).Handle
    $src = [System.Windows.Interop.HwndSource]::FromHwnd($script:hudHwnd)
    if ($src) {
        $src.AddHook([System.Windows.Interop.HwndSourceHook]{
            param([IntPtr]$hwnd, [int]$msg, [IntPtr]$wParam, [IntPtr]$lParam, [ref]$handled)
            if ($msg -eq [DeskCatWin32]::WM_HOTKEY) {
                $hkId = $wParam.ToInt32()
                if ($hkId -eq $script:HOTKEY_ID) {
                    $handled.Value = $true
                    Toggle-AdjacentPanel
                } elseif ($hkId -eq $script:HOTKEY_DRAWER_ID) {
                    $handled.Value = $true
                    $wasVis = [bool]($script:panelWin -and $script:panelWin.IsVisible)
                    Toggle-AdjacentPanel
                    if (-not $wasVis -and $script:webView -and $script:webView.CoreWebView2) {
                        try { $script:webView.CoreWebView2.PostWebMessageAsString('{"type":"focus_warroom"}') } catch {}
                    }
                }
            }
            return [IntPtr]::Zero
        })
    }
    if ($script:pendingHotkey) {
        Sync-GlobalHotkey $script:pendingHotkey
    }
})

# Initial paint
try {
    $initData = if ($RenderPreviewPng -and $PreviewFixture) {
        Get-Content -LiteralPath $PreviewFixture -Raw -Encoding UTF8 | ConvertFrom-Json
    } else { Invoke-DeskCatApi "get_hud_data" }
    if ($initData -and $initData.settings) { $script:pendingHotkey = [string]$initData.settings.hotkey }
    Update-HudView $initData
} catch {
    Update-HudView $null
}

# Preview render mode
if ($RenderPreviewPng) {
    $card.Measure((New-Object System.Windows.Size([double]::PositiveInfinity, [double]::PositiveInfinity)))
    $sz = $card.DesiredSize
    $card.Arrange((New-Object System.Windows.Rect(0, 0, $sz.Width, $sz.Height)))
    $card.UpdateLayout()
    $scale = 2.0
    $pw = [int][math]::Ceiling($sz.Width * $scale)
    $ph = [int][math]::Ceiling($sz.Height * $scale)
    $dpi = [double](96.0 * $scale)
    $rtb = New-Object System.Windows.Media.Imaging.RenderTargetBitmap($pw, $ph, $dpi, $dpi, [System.Windows.Media.PixelFormats]::Pbgra32)
    $rtb.Render($card)
    $enc = New-Object System.Windows.Media.Imaging.PngBitmapEncoder
    $enc.Frames.Add([System.Windows.Media.Imaging.BitmapFrame]::Create($rtb))
    $outDir = Split-Path -Parent $RenderPreviewPng
    if ($outDir) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    $fs = [System.IO.File]::Open($RenderPreviewPng, [System.IO.FileMode]::Create)
    try { $enc.Save($fs) } finally { $fs.Close() }
    Write-Host "RENDERED_HUD_PNG=$RenderPreviewPng ($($sz.Width)x$($sz.Height))"
    exit 0
}

# Timers
$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromSeconds(15)
$timer.Add_Tick({ Refresh-Once })
$timer.Start()

$sigTimer = New-Object System.Windows.Threading.DispatcherTimer
$sigTimer.Interval = [TimeSpan]::FromMilliseconds(250)
$sigTimer.Add_Tick({
    if ($toggleEvent -and $toggleEvent.WaitOne(0)) {
        Toggle-AdjacentPanel
    }
})
$sigTimer.Start()

$script:displayChangedHandler = [System.EventHandler]{
    param($s, $e)
    try {
        $window.Dispatcher.BeginInvoke([System.Action]{
            Ensure-HudOnScreen
            if ($script:panelWin -and $script:panelWin.IsVisible) {
                Position-Panel
            }
        }) | Out-Null
    } catch {}
}
if (-not $isTestMode) {
    try { [Microsoft.Win32.SystemEvents]::add_DisplaySettingsChanged($script:displayChangedHandler) } catch {}
}

$window.Add_Closed({
    $script:appClosing = $true
    Stop-PanelInteraction $false
    $timer.Stop()
    $sigTimer.Stop()
    if ($script:panelInteractTimer) { try { $script:panelInteractTimer.Stop() } catch {} }
    if (-not $isTestMode -and $script:displayChangedHandler) {
        try { [Microsoft.Win32.SystemEvents]::remove_DisplaySettingsChanged($script:displayChangedHandler) } catch {}
    }
    if ($script:hudHwnd -ne [IntPtr]::Zero) {
        [void][DeskCatWin32]::UnregisterHotKey($script:hudHwnd, $script:HOTKEY_ID)
        [void][DeskCatWin32]::UnregisterHotKey($script:hudHwnd, $script:HOTKEY_DRAWER_ID)
    }
    if ($script:panelWin) { try { $script:panelWin.Close() } catch {} }
    if ($script:trayIcon) {
        try { $script:trayIcon.Visible = $false; $script:trayIcon.Dispose() } catch {}
    }
    if ($toggleEvent) { try { $toggleEvent.Dispose() } catch {} }
    if ($mutex) {
        try { $mutex.ReleaseMutex() } catch {}
        $mutex.Dispose()
    }
})

[void]$window.ShowDialog()
