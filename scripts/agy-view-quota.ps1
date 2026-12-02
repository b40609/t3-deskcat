# Runs the official interactive quota panel with a session-only status line.
$ErrorActionPreference = 'Stop'
$Host.UI.RawUI.WindowTitle = 'Antigravity Models and Quota'
$settings = @{
    statusLine = @{
        type = 'command'
        command = '"%DESKCAT_AGY_NODE%" "%DESKCAT_AGY_STATUSLINE%"'
        stack_with_default = $true
    }
} | ConvertTo-Json -Depth 4 -Compress

# Windows PowerShell 5 strips quotes from arguments passed directly to native programs.
# .NET's environment support lets the official CLI receive the JSON argument intact.
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $env:DESKCAT_LOGIN_EXE
$start.UseShellExecute = $false
$start.Arguments = '-i /usage --settings "' + $settings.Replace('"', '\"') + '"'
$child = [System.Diagnostics.Process]::Start($start)
$child.WaitForExit()
exit $child.ExitCode
