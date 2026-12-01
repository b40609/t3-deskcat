# T3 DeskCat — Interactive sign-in helper for official `agy` CLI profile homes.
# Reads all parameters strictly from environment variables (never builds shell strings).
$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$label = if ($env:DESKCAT_LOGIN_LABEL) { $env:DESKCAT_LOGIN_LABEL } else { "Antigravity" }
$profileHome = if ($env:DESKCAT_LOGIN_HOME) { $env:DESKCAT_LOGIN_HOME } else { "(default)" }
$exe = $env:DESKCAT_LOGIN_EXE

$Host.UI.RawUI.WindowTitle = "T3 DeskCat - agy login: $label"
Write-Host "========================================================" -ForegroundColor Cyan
Write-Host " T3 DeskCat — 官方 agy 登入：$label" -ForegroundColor Cyan
Write-Host " 獨立目錄：$profileHome" -ForegroundColor DarkGray
Write-Host "========================================================" -ForegroundColor Cyan
Write-Host " 1. 請登入對應此卡片的 Google 帳號（可複製下方官方連結到指定瀏覽器設定檔）"
Write-Host " 2. 若瀏覽器顯示授權碼，複製貼到這裡按 Enter 即可"
Write-Host " 3. 看到額度回報代表成功，回到 DeskCat 等待幾秒或點刷新即可看到即時百分比"
Write-Host ""

if ([string]::IsNullOrWhiteSpace($exe) -or -not (Test-Path -LiteralPath $exe)) {
    Write-Host "找不到 agy CLI 執行檔：$exe" -ForegroundColor Red
} else {
    & $exe -p /usage
}

Write-Host ""
Write-Host "完成後可按任意鍵關閉此視窗..." -ForegroundColor Green
$null = $Host.UI.RawUI.ReadKey("NoEcho,IncludeKeyDown")
