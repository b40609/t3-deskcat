# Runs the official interactive quota panel with a session-only status line.
$ErrorActionPreference = 'Stop'
$Host.UI.RawUI.WindowTitle = 'Antigravity Models and Quota'
$settings = @{
    statusLine = @{
        type = 'command'
        command = ('"{0}" "{1}"' -f $env:DESKCAT_AGY_NODE, $env:DESKCAT_AGY_STATUSLINE)
        stack_with_default = $true
    }
} | ConvertTo-Json -Depth 4 -Compress

# Windows PowerShell 5 strips quotes from arguments passed directly to native programs.
# Double any run of backslashes before a quote, then escape the quote for the Windows argv parser.
$escaped = $settings -replace '(\\*)"', '$1$1\"'
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $env:DESKCAT_LOGIN_EXE
$start.UseShellExecute = $false
$start.Arguments = '-i /usage --settings "' + $escaped + '"'
$child = [System.Diagnostics.Process]::Start($start)
$child.WaitForExit()
exit $child.ExitCode
