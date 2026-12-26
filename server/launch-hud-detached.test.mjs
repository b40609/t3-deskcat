import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const psQuote = (s) => s.replace(/'/g, "''");

test("detached-launch.ps1 與 launch-hud-detached.ps1 透過桌面 explorer SWC_DESKTOP 啟動 Startup 捷徑，且不呼叫 Start-Process", () => {
  const helperSrc = read("scripts/lib/detached-launch.ps1");
  const launcherSrc = read("scripts/launch-hud-detached.ps1");
  const hudSrc = read("scripts/deskcat-hud.ps1");
  const openAppSrc = read("scripts/open-web-app.ps1");

  const helperCodeLines = helperSrc.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  const launcherCodeLines = launcherSrc.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  const helperCode = helperCodeLines.join("\n");

  assert.match(helperCode, /FindWindowSW\(0,\s*\$null,\s*8,/);
  assert.match(helperCode, /\.ShellExecute\(/);
  assert.match(helperSrc, /T3 DeskCat\.lnk/);
  assert.match(helperSrc, /IsProcessInJob/);
  assert.match(launcherSrc, /lib\\detached-launch\.ps1/);
  assert.match(hudSrc, /lib\\detached-launch\.ps1/);
  assert.match(openAppSrc, /lib\\detached-launch\.ps1/);
  assert.match(openAppSrc, /Test-DeskCatProcessOutsideCallerJob/);
  assert.match(openAppSrc, /Failed to start detached T3 DeskCat server on port/);
  assert.doesNotMatch(
    hudSrc.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join("\n"),
    /launch-hud-detached\.ps1/,
    "deskcat-hud.ps1 不可 dot-source 帶頂層 param() 的 launch-hud-detached.ps1",
  );

  for (const [name, lines] of [
    ["scripts/lib/detached-launch.ps1", helperCodeLines],
    ["scripts/launch-hud-detached.ps1", launcherCodeLines],
  ]) {
    for (const line of lines) {
      assert.doesNotMatch(
        line,
        /(?:^|[;|&{(])\s*Start-Process\b/i,
        `${name} 不可呼叫 Start-Process：${line.trim()}`,
      );
    }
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

test("dot-source 載入 detached-launch.ps1 不含頂層 param() 且不會覆寫呼叫者的 port（含 AST 檢查）", () => {
  if (process.platform !== "win32") return;
  const helperPath = join(ROOT, "scripts", "lib", "detached-launch.ps1");
  const launcherPath = join(ROOT, "scripts", "launch-hud-detached.ps1");
  const hudPath = join(ROOT, "scripts", "deskcat-hud.ps1");
  const openAppPath = join(ROOT, "scripts", "open-web-app.ps1");

  const psScript = `
$ErrorActionPreference = 'Stop'
# 1) 四支腳本 Parser + AST 檢查
foreach ($p in @('${psQuote(helperPath)}', '${psQuote(launcherPath)}', '${psQuote(hudPath)}', '${psQuote(openAppPath)}')) {
    $tokens = $null
    $errs = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$tokens, [ref]$errs)
    if ($errs -and $errs.Count -gt 0) {
        throw ("Parse error in " + $p + ": " + (($errs | ForEach-Object { $_.Message }) -join "; "))
    }
    if ($p -eq '${psQuote(helperPath)}') {
        if ($null -ne $ast.ParamBlock) {
            throw "detached-launch.ps1 must not declare a top-level param() block"
        }
    }
    if ($p -eq '${psQuote(helperPath)}' -or $p -eq '${psQuote(launcherPath)}') {
        $startCmds = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] -and $n.GetCommandName() -match '^Start-Process$' }, $true))
        if ($startCmds.Count -gt 0) {
            throw ($p + " must not invoke Start-Process")
        }
    }
}

# 2) 真實執行行為檢查：模擬 deskcat-hud.ps1 ($script:port) 與 open-web-app.ps1 ($port) dot-source helper 後 port 不變
$script:port = 18765
. '${psQuote(helperPath)}'
$afterScriptPort = $script:port
$hasShellExec = [bool](Get-Command Invoke-ExplorerDesktopShellExecute -ErrorAction SilentlyContinue)
$hasJobProbe = [bool]("DeskCatJobProbe" -as [type])

$port = 18766
. '${psQuote(helperPath)}'
$afterLocalPort = $port

[pscustomobject]@{
    afterScriptPort = $afterScriptPort
    afterLocalPort  = $afterLocalPort
    hasShellExec    = $hasShellExec
    hasJobProbe     = $hasJobProbe
} | ConvertTo-Json -Compress
`;
  const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
  const out = JSON.parse(raw);
  assert.equal(out.afterScriptPort, 18765);
  assert.equal(out.afterLocalPort, 18766);
  assert.equal(out.hasShellExec, true);
  assert.equal(out.hasJobProbe, true);
});

test("Job 隔離判定（含 conhost.exe 限定）與 HUD 命令列邊界比對涵蓋所有正負案例", () => {
  if (process.platform !== "win32") return;
  const helperPath = join(ROOT, "scripts", "lib", "detached-launch.ps1");

  const psScript = `
$ErrorActionPreference = 'Stop'
. '${psQuote(helperPath)}'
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
    # 負例 5：no_job 的非 conhost.exe 父進程直接將子 node 放入私有 Job，不可誤判為 console Job
    750 = [pscustomobject]@{ ProcessId = 750; ParentProcessId = 100; Name = 'SomeIDE.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(25) }
    751 = [pscustomobject]@{ ProcessId = 751; ParentProcessId = 750; Name = 'node.exe';       CommandLine = ''; CreationDate = $t0.AddSeconds(26) }
    # HUD 比對正負例
    800 = [pscustomobject]@{ ProcessId = 800; ParentProcessId = 300; Name = 'powershell.exe'; CommandLine = 'powershell.exe -STA -NoProfile -ExecutionPolicy Bypass -File "C:\\repo\\scripts\\deskcat-hud.ps1"'; CreationDate = $t0.AddSeconds(40) }
    801 = [pscustomobject]@{ ProcessId = 801; ParentProcessId = 200; Name = 'pwsh.exe';       CommandLine = 'pwsh.exe -Command "Write-Host -File scripts\\deskcat-hud.ps1"'; CreationDate = $t0.AddSeconds(41) }
    802 = [pscustomobject]@{ ProcessId = 802; ParentProcessId = 200; Name = 'powershell.exe'; CommandLine = 'powershell.exe -File scripts\\deskcat-hud.ps1 -RenderPreviewPng out.png'; CreationDate = $t0.AddSeconds(42) }
    803 = [pscustomobject]@{ ProcessId = 803; ParentProcessId = 300; Name = 'powershell.exe'; CommandLine = 'powershell.exe -File "C:\\repo\\scripts\\my-deskcat-hud.ps1"'; CreationDate = $t0.AddSeconds(43) }
    804 = [pscustomobject]@{ ProcessId = 804; ParentProcessId = 300; Name = 'powershell.exe'; CommandLine = 'powershell.exe -File:scripts\\deskcat-hud.ps1'; CreationDate = $t0.AddSeconds(44) }
    805 = [pscustomobject]@{ ProcessId = 805; ParentProcessId = 200; Name = 'powershell.exe'; CommandLine = 'powershell.exe -File foo.ps1 bar\\deskcat-hud.ps1'; CreationDate = $t0.AddSeconds(45) }
    806 = [pscustomobject]@{ ProcessId = 806; ParentProcessId = 300; Name = 'pwsh.exe';       CommandLine = 'pwsh.exe -f "C:\\Users\\user\\Desktop\\專案\\t3-deskcat\\scripts\\deskcat-hud.ps1"'; CreationDate = $t0.AddSeconds(46) }
    807 = [pscustomobject]@{ ProcessId = 807; ParentProcessId = 200; Name = 'powershell.exe'; CommandLine = 'powershell.exe -EncodedCommand ZABlAHMAYwBhAHQA -File scripts\\deskcat-hud.ps1'; CreationDate = $t0.AddSeconds(47) }
}
$jobs = @{
    100 = 'no_job'; 200 = 'in_job'; 201 = 'in_job'; 202 = 'in_job'
    300 = 'no_job'; 301 = 'no_job'; 302 = 'no_job'; 303 = 'in_job'
    400 = 'in_job'; 401 = 'in_job'
    500 = 'in_job'
    600 = 'in_job'; 601 = 'in_job'
    700 = 'no_job'; 701 = 'in_job'
    750 = 'no_job'; 751 = 'in_job'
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
    nonConhostParent = Test-DeskCatProcessOutsideCallerJob -TargetPid 751 -ProcessMap $map -CallerJobAncestorPids $caller.jobAncestorPids -JobChecker $checker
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
  assert.deepEqual(out.matchedHudPids, [800, 804, 806]);
  assert.equal(out.hudNoJob.ok, true);
  assert.equal(out.hudNoJob.mode, "no_job");
  assert.equal(out.nodeNoJobParent.ok, true);
  assert.equal(out.nodeNoJobParent.mode, "no_job_parent");
  assert.equal(out.hudInJobRejected.ok, false);
  assert.equal(out.sameT3Tree.ok, false);
  assert.equal(out.orphanInJob.ok, false);
  assert.equal(out.otherIdeJob.ok, false);
  assert.equal(out.pidReuseSpoof.ok, false);
  assert.equal(out.nonConhostParent.ok, false);
  assert.match(out.nonConhostParent.reason, /conhost\.exe/);
});

test("Invoke-DeskCatDetachedLaunch 冷啟動等待迴圈結束後重抓行程表，不會因快照競態誤報失敗，且能攔下同 Job 進程", () => {
  if (process.platform !== "win32") return;
  const launcherPath = join(ROOT, "scripts", "launch-hud-detached.ps1");
  const tempDir = mkdtempSync(join(tmpdir(), "deskcat-launch-test-"));
  const fakeShortcut = join(tempDir, "fake-deskcat.lnk");
  writeFileSync(fakeShortcut, "fake-shortcut", "utf8");

  try {
    const psScript = `
$ErrorActionPreference = 'Stop'
. '${psQuote(launcherPath)}'

$t0 = [datetime]'2026-12-26T10:00:00Z'
$baseMap = @{
    900100 = [pscustomobject]@{ ProcessId = 900100; ParentProcessId = 1;      Name = 'explorer.exe';   CommandLine = ''; CreationDate = $t0 }
    900200 = [pscustomobject]@{ ProcessId = 900200; ParentProcessId = 900100; Name = 'T3 Code.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(1) }
    $PID   = [pscustomobject]@{ ProcessId = $PID;   ParentProcessId = 900200; Name = 'powershell.exe'; CommandLine = ''; CreationDate = $t0.AddSeconds(2) }
}
$hudOnlyMap = $baseMap.Clone()
$hudOnlyMap[900300] = [pscustomobject]@{ ProcessId = 900300; ParentProcessId = 900100; Name = 'conhost.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(10) }
$hudOnlyMap[900301] = [pscustomobject]@{ ProcessId = 900301; ParentProcessId = 900300; Name = 'powershell.exe'; CommandLine = 'powershell.exe -STA -File "C:\\repo\\scripts\\deskcat-hud.ps1"'; CreationDate = $t0.AddSeconds(11) }

$fullOkMap = $hudOnlyMap.Clone()
$fullOkMap[900302] = [pscustomobject]@{ ProcessId = 900302; ParentProcessId = 900301; Name = 'conhost.exe';    CommandLine = ''; CreationDate = $t0.AddSeconds(12) }
$fullOkMap[900303] = [pscustomobject]@{ ProcessId = 900303; ParentProcessId = 900302; Name = 'node.exe';       CommandLine = 'node server/index.mjs'; CreationDate = $t0.AddSeconds(13) }

$badJobMap = $hudOnlyMap.Clone()
$badJobMap[900401] = [pscustomobject]@{ ProcessId = 900401; ParentProcessId = $PID;   Name = 'node.exe';       CommandLine = 'node server/index.mjs'; CreationDate = $t0.AddSeconds(14) }

$jobs = @{
    900100 = 'no_job'
    900200 = 'in_job'
    $PID   = 'in_job'
    900300 = 'no_job'
    900301 = 'no_job'
    900302 = 'no_job'
    900303 = 'in_job'
    900401 = 'in_job'
}
$checker = { param([int]$p) $jobs[$p] }

# 子案例 A：冷啟動等待迴圈第 1 輪快照還缺 node(900303)，迴圈後重抓才出現 -> 應成功
$script:mode = 'race_once'
$script:mapCalls = 0
$script:launchCalls = 0
function Get-DeskCatProcessMap {
    $script:mapCalls++
    if ($script:mode -eq 'race_once') {
        if ($script:mapCalls -eq 1) { return $baseMap }
        if ($script:mapCalls -eq 2) { return $hudOnlyMap }
        return $fullOkMap
    }
    if ($script:mode -eq 'race_twice') {
        if ($script:mapCalls -eq 1) { return $baseMap }
        if ($script:mapCalls -le 3) { return $hudOnlyMap }
        return $fullOkMap
    }
    if ($script:mapCalls -eq 1) { return $baseMap }
    return $badJobMap
}
function Get-DeskCatRunningTargets {
    param([int]$Port, [hashtable]$ProcessMap)
    if ($script:mapCalls -eq 1) {
        return [pscustomobject]@{ hudProcs = @(); hudMutexExists = $false; serverPids = @() }
    }
    $hudProcs = @($ProcessMap.Values | Where-Object { Test-DeskCatHudCommandLine -CommandLine $_.CommandLine })
    $spids = if ($script:mode -eq 'bad_job') { @(900401) } else { @(900303) }
    return [pscustomobject]@{ hudProcs = $hudProcs; hudMutexExists = $true; serverPids = $spids }
}
function Test-DeskCatPortOpen { param([int]$Port) return ($script:mapCalls -ge 2) }
function Invoke-ExplorerDesktopShellExecute {
    param([string]$FilePath, [string]$Arguments = '', [string]$WorkingDirectory = '', [string]$Verb = 'open', [int]$ShowCmd = 0)
    $script:launchCalls++
}

$codeA = Invoke-DeskCatDetachedLaunch -ShortcutPath '${psQuote(fakeShortcut)}' -Port 59876 -TimeoutSec 5 -Json -JobChecker $checker
$callsA = $script:mapCalls
$launchesA = $script:launchCalls

# 子案例 B：二次競態保底重抓（第 3 次仍缺 PID 900303，第 4 次才出現）-> 仍應成功
$script:mode = 'race_twice'
$script:mapCalls = 0
$script:launchCalls = 0
$codeB = Invoke-DeskCatDetachedLaunch -ShortcutPath '${psQuote(fakeShortcut)}' -Port 59876 -TimeoutSec 5 -Json -JobChecker $checker
$callsB = $script:mapCalls
$launchesB = $script:launchCalls

# 子案例 C：冷啟動後 server 落在呼叫者 Job 內 -> 應失敗（return 1）
$script:mode = 'bad_job'
$script:mapCalls = 0
$script:launchCalls = 0
$codeC = Invoke-DeskCatDetachedLaunch -ShortcutPath '${psQuote(fakeShortcut)}' -Port 59876 -TimeoutSec 5 -Json -JobChecker $checker
$launchesC = $script:launchCalls

[Console]::Out.WriteLine("___SUMMARY___")
[Console]::Out.WriteLine(([pscustomobject]@{
    codeA = $codeA; callsA = $callsA; launchesA = $launchesA
    codeB = $codeB; callsB = $callsB; launchesB = $launchesB
    codeC = $codeC; launchesC = $launchesC
} | ConvertTo-Json -Compress))
`;
    const raw = execFileSync("powershell.exe", ["-NoProfile", "-Command", psScript], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    const [jsonStream, summaryText] = raw.split("___SUMMARY___");
    assert.ok(summaryText, "缺少摘要輸出");
    const out = JSON.parse(summaryText.trim());
    // 依序切出三份 Invoke-DeskCatDetachedLaunch -Json 的物件（每個皆以單獨行 '{' 開頭、'}' 結尾）
    const jsonBlocks = [...jsonStream.matchAll(/^\{[\s\S]*?^\}/gm)].map((m) => JSON.parse(m[0]));
    assert.equal(jsonBlocks.length, 3);
    assert.equal(out.codeA, 0);
    assert.equal(out.launchesA, 1);
    assert.ok(out.callsA >= 3, `預期至少重抓 3 次行程表，實得 ${out.callsA}`);
    assert.equal(jsonBlocks[0].ok, true);
    assert.equal(jsonBlocks[0].action, "launched");
    assert.equal(jsonBlocks[0].server[0].pid, 900303);
    assert.equal(jsonBlocks[0].server[0].mode, "no_job_parent");
    assert.equal(out.codeB, 0);
    assert.equal(out.launchesB, 1);
    assert.equal(out.callsB, 4);
    assert.equal(jsonBlocks[1].ok, true);
    assert.equal(out.codeC, 1);
    assert.equal(out.launchesC, 1);
    assert.equal(jsonBlocks[2].ok, false);
    assert.ok(jsonBlocks[2].errors.length >= 1);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
