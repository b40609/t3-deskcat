import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

test("launch-hud-detached.ps1 透過桌面 explorer SWC_DESKTOP 啟動 Startup 捷徑，且不呼叫 Start-Process", () => {
  const src = read("scripts/launch-hud-detached.ps1");
  const codeLines = src.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  const code = codeLines.join("\n");
  assert.match(code, /FindWindowSW\(0,\s*\$null,\s*8,/);
  assert.match(code, /\.ShellExecute\(/);
  assert.match(src, /T3 DeskCat\.lnk/);
  assert.match(src, /IsProcessInJob/);
  for (const line of codeLines) {
    assert.doesNotMatch(line, /(?:^|[;|&{(])\s*Start-Process\b/i, `固定獨立啟動腳本不可呼叫 Start-Process：${line.trim()}`);
  }
});

test("deskcat-hud.ps1 的 Ensure-WebServer 優先走桌面 explorer，且只在自身 no_job 時才退回 Start-Process", () => {
  const src = read("scripts/deskcat-hud.ps1");
  const start = src.indexOf("function Ensure-WebServer");
  const end = src.indexOf("function Open-CockpitApp");
  assert.ok(start > 0 && end > start, "找不到 Ensure-WebServer");
  const fn = src.slice(start, end);
  assert.match(fn, /Invoke-ExplorerDesktopShellExecute/);
  assert.match(fn, /\$selfJob\s*-ne\s*"no_job"/);
});

test("launch-hud-detached.ps1 的 PowerShell 語法與 Job 隔離判定涵蓋所有正負案例", () => {
  if (process.platform !== "win32") return;
  const scriptPath = join(ROOT, "scripts", "launch-hud-detached.ps1");
  const hudPath = join(ROOT, "scripts", "deskcat-hud.ps1");
  const openAppPath = join(ROOT, "scripts", "open-web-app.ps1");

  const psScript = `
$ErrorActionPreference = 'Stop'
# 1) Parser + AST 驗證（無語法錯誤，且 launch-hud-detached.ps1 不包含任何 Start-Process 指令節點）
foreach ($p in @('${scriptPath.replace(/'/g, "''")}', '${hudPath.replace(/'/g, "''")}', '${openAppPath.replace(/'/g, "''")}')) {
    $tokens = $null
    $errs = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$tokens, [ref]$errs)
    if ($errs -and $errs.Count -gt 0) {
        throw ("Parse error in " + $p + ": " + ($errs | ForEach-Object { $_.Message }) -join "; ")
    }
    if ($p -eq '${scriptPath.replace(/'/g, "''")}') {
        $startCmds = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -match '^Start-Process$' }, $true))
        if ($startCmds.Count -gt 0) {
            throw "launch-hud-detached.ps1 must not invoke Start-Process"
        }
    }
}

# 2) dot-source 載入函式並驗證 Test-DeskCatProcessOutsideCallerJob 的 7 組正負例
. '${scriptPath.replace(/'/g, "''")}'
$t0 = [datetime]'2026-12-26T10:00:00Z'
$map = @{
    100 = [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1;   Name = 'explorer.exe';   CommandLine = ''; CreationDate = $t0 }
    200 = [pscustomobject]@{ ProcessId = 200; ParentProcessId = 100; Name = 'T3 Code.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(1) }
    201 = [pscustomobject]@{ ProcessId = 201; ParentProcessId = 200; Name = 'pwsh.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(2) }
    202 = [pscustomobject]@{ ProcessId = 202; ParentProcessId = 201; Name = 'powershell.exe'; CommandLine = ''; CreationDate = $t0.AddSeconds(3) }
    # 正例 1：桌面 explorer -> conhost (no_job) -> HUD powershell (no_job)
    300 = [pscustomobject]@{ ProcessId = 300; ParentProcessId = 100; Name = 'conhost.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(10) }
    301 = [pscustomobject]@{ ProcessId = 301; ParentProcessId = 300; Name = 'powershell.exe'; CommandLine = ''; CreationDate = $t0.AddSeconds(11) }
    # 正例 2：獨立 HUD -> conhost (no_job) -> node (in_job 私有 console Job)
    302 = [pscustomobject]@{ ProcessId = 302; ParentProcessId = 301; Name = 'conhost.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(12) }
    303 = [pscustomobject]@{ ProcessId = 303; ParentProcessId = 302; Name = 'node.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(13) }
    # 負例 1：呼叫者同 T3 Code Job 內另一分頁啟動的 node
    400 = [pscustomobject]@{ ProcessId = 400; ParentProcessId = 200; Name = 'pwsh.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(14) }
    401 = [pscustomobject]@{ ProcessId = 401; ParentProcessId = 400; Name = 'node.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(15) }
    # 負例 2：孤兒 in_job 進程（父進程 999 已不存在）
    500 = [pscustomobject]@{ ProcessId = 500; ParentProcessId = 999; Name = 'node.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(16) }
    # 負例 3：外部有 Job 的 IDE 終端啟動的 node
    600 = [pscustomobject]@{ ProcessId = 600; ParentProcessId = 100; Name = 'Code.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(17) }
    601 = [pscustomobject]@{ ProcessId = 601; ParentProcessId = 600; Name = 'node.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(18) }
    # 負例 4：PID 重用（父進程 700 比子進程 701 晚啟動，不應誤認 700 是真父進程）
    700 = [pscustomobject]@{ ProcessId = 700; ParentProcessId = 100; Name = 'conhost.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(30) }
    701 = [pscustomobject]@{ ProcessId = 701; ParentProcessId = 700; Name = 'node.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(20) }
    # HUD 比對正負例：只認 -File ...deskcat-hud.ps1，不誤認 -Command 提到字串或測試模式
    800 = [pscustomobject]@{ ProcessId = 800; ParentProcessId = 300; Name = 'powershell.exe'; CommandLine = 'powershell.exe -STA -NoProfile -ExecutionPolicy Bypass -File "C:\\repo\\scripts\\deskcat-hud.ps1"'; CreationDate = $t0.AddSeconds(40) }
    801 = [pscustomobject]@{ ProcessId = 801; ParentProcessId = 200; Name = 'pwsh.exe';       CommandLine = 'pwsh.exe -Command "Write-Host deskcat-hud.ps1"'; CreationDate = $t0.AddSeconds(41) }
    802 = [pscustomobject]@{ ProcessId = 802; ParentProcessId = 200; Name = 'powershell.exe'; CommandLine = 'powershell.exe -File scripts\\deskcat-hud.ps1 -RenderPreviewPng out.png'; CreationDate = $t0.AddSeconds(42) }
}
$jobs = @{
    100 = 'no_job'; 200 = 'in_job'; 201 = 'in_job'; 202 = 'in_job'
    300 = 'no_job'; 301 = 'no_job'; 302 = 'no_job'; 303 = 'in_job'
    400 = 'in_job'; 401 = 'in_job'
    500 = 'in_job'
    600 = 'in_job'; 601 = 'in_job'
    700 = 'no_job'; 701 = 'in_job'
}
$checker = { param([int]$p) $jobs[$p] }
$caller = Get-DeskCatCallerJobAncestors -CallerPid 202 -ProcessMap $map -JobChecker $checker
$targets = Get-DeskCatRunningTargets -Port 59999 -ProcessMap $map

$res = [pscustomobject]@{
    callerAncestors  = @($caller.jobAncestorPids)
    matchedHudPids   = @($targets.hudProcs | ForEach-Object { $_.ProcessId })
    hudNoJob         = Test-DeskCatProcessOutsideCallerJob -TargetPid 301 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -RequireDirectNoJob -JobChecker $checker
    nodeNoJobParent  = Test-DeskCatProcessOutsideCallerJob -TargetPid 303 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -JobChecker $checker
    hudInJobRejected = Test-DeskCatProcessOutsideCallerJob -TargetPid 303 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -RequireDirectNoJob -JobChecker $checker
    sameT3Tree       = Test-DeskCatProcessOutsideCallerJob -TargetPid 401 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -JobChecker $checker
    orphanInJob      = Test-DeskCatProcessOutsideCallerJob -TargetPid 500 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -JobChecker $checker
    otherIdeJob      = Test-DeskCatProcessOutsideCallerJob -TargetPid 601 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -JobChecker $checker
    pidReuseSpoof    = Test-DeskCatProcessOutsideCallerJob -TargetPid 701 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -JobChecker $checker
}
$res | ConvertTo-Json -Depth 5
`;
  const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  const out = JSON.parse(raw);
  assert.deepEqual(out.callerAncestors, [202, 201, 200]);
  assert.deepEqual(out.matchedHudPids, [800]);
  assert.equal(out.hudNoJob.ok, true);
  assert.equal(out.hudNoJob.mode, "no_job");
  assert.equal(out.nodeNoJobParent.ok, true);
  assert.equal(out.nodeNoJobParent.mode, "no_job_parent");
  assert.equal(out.hudInJobRejected.ok, false);
  assert.equal(out.sameT3Tree.ok, false);
  assert.equal(out.orphanInJob.ok, false);
  assert.equal(out.otherIdeJob.ok, false);
  assert.equal(out.pidReuseSpoof.ok, false);
});
