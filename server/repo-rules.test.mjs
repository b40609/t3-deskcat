// repo 規則的機器檢查。
// AGENTS.md 與交接檔裡反覆出現、原本只靠人記得的規則，改成每次 `npm test`（CI 也跑）都會檢查的斷言。
// 每一條都只讀 repo 內的檔案，不碰網路、不啟動任何程式。
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "target", "gen"]);

const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

/** repo 內符合條件的檔案（相對路徑、正斜線），不進 node_modules、dist、target。 */
function walk(dir, keep) {
  const out = [];
  const visit = (rel) => {
    for (const name of readdirSync(join(ROOT, rel))) {
      if (SKIP_DIRS.has(name)) continue;
      const child = rel ? `${rel}/${name}` : name;
      if (statSync(join(ROOT, child)).isDirectory()) visit(child);
      else if (keep(child)) out.push(child);
    }
  };
  if (existsSync(join(ROOT, dir))) visit(dir);
  return out.sort();
}

const isTestFile = (rel) => /\.test\.mjs$/.test(rel);
/** 去掉整行註解（`//`、`#`、` * `），避免「說明不要這樣做」的註解被當成違規。 */
const codeLines = (text) =>
  text.split(/\r?\n/).filter((line) => !/^\s*(\/\/|#|\*|\/\*)/.test(line));

const pkg = JSON.parse(read("package.json"));
const serverIndex = read("server/index.mjs");
const serverCommands = [...new Set([...serverIndex.matchAll(/cmd === "([a-z0-9_]+)"/g)].map((m) => m[1]))].sort();
const frontendFiles = walk("src", (rel) => rel.endsWith(".ts"));
const frontendCommands = [
  ...new Set(
    frontendFiles.flatMap((rel) =>
      [...read(rel).matchAll(/\b(?:invoke|call)(?:<[^()]*>)?\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]),
    ),
  ),
].sort();

// ---------- 指令接線：前端、橋接層、伺服器三邊要對得起來 ----------

// 只存在於 Tauri 桌面殼（寵物視窗）的指令；Web 版伺服器本來就不處理。
const TAURI_ONLY_COMMANDS = ["hide_bubble", "save_pet_position", "show_bubble", "toggle_panel"];

// 伺服器有處理、但 repo 內（前端、頁面、scripts）沒有任何呼叫者的指令。
// 新增指令請接上呼叫端；真的要留一個沒人呼叫的指令，在這裡寫明原因。
const COMMANDS_WITHOUT_CALLER = {
  launch_agy_profile_login: "Tauri 版有同名指令；Web 版面板目前走 agy_connect_* 流程，沒有按鈕會呼叫它",
  scan_auto_relay_now: "自動接力的手動掃描入口，面板沒有對應按鈕",
};

test("指令接線：伺服器掃得到指令，前端也掃得到呼叫（確認這組檢查不是空轉）", () => {
  assert.ok(serverCommands.length >= 40, `伺服器指令只掃到 ${serverCommands.length} 個`);
  assert.ok(frontendCommands.length >= 40, `前端呼叫只掃到 ${frontendCommands.length} 個`);
  for (const known of ["get_snapshot", "update_settings", "set_omnikit_disposition"]) {
    assert.ok(serverCommands.includes(known), `伺服器應該有 ${known}`);
    assert.ok(frontendCommands.includes(known), `前端應該會呼叫 ${known}`);
  }
});

test("指令接線：前端呼叫的指令伺服器都有處理，只在 Tauri 殼內的要列名", () => {
  const unhandled = frontendCommands.filter((cmd) => !serverCommands.includes(cmd));
  assert.deepEqual(unhandled, TAURI_ONLY_COMMANDS);
});

test("指令接線：橋接層點名的指令（特殊處理、帶動作權杖）伺服器都有處理", () => {
  const named = [...new Set([...read("src/bridge.ts").matchAll(/cmd === "([a-z0-9_]+)"/g)].map((m) => m[1]))].sort();
  assert.ok(named.length >= 8, `橋接層只掃到 ${named.length} 個指令`);
  assert.deepEqual(named.filter((cmd) => !serverCommands.includes(cmd)), []);
});

test("指令接線：伺服器處理的指令都有呼叫者，沒有的要列名並寫原因", () => {
  const callers = [
    ...frontendFiles,
    ...walk("", (rel) => /^[^/]+\.html$/.test(rel)),
    ...walk("scripts", (rel) => /\.(mjs|ps1)$/.test(rel)),
  ]
    .map(read)
    .join("\n");
  // 以引號或 `/` 開頭、引號或 `?` 結尾才算一次呼叫（"cmd"、'cmd'、`/api/invoke/cmd`）。
  const mentioned = (cmd) => new RegExp("[\"'`/]" + cmd + "[\"'`?]").test(callers);
  const orphans = serverCommands.filter((cmd) => !mentioned(cmd));
  assert.deepEqual(orphans, Object.keys(COMMANDS_WITHOUT_CALLER).sort());
});

// ---------- 建置與啟動（AGENTS.md 第 1、2 條） ----------

test("建置：npm scripts 不直接跑 cargo build，build:exe 走 tauri build --no-bundle", () => {
  for (const [name, command] of Object.entries(pkg.scripts)) {
    assert.ok(!/cargo\s+build/.test(command), `npm script ${name} 不可以直接跑 cargo build`);
  }
  assert.equal(pkg.scripts["build:exe"], "tauri build --no-bundle");
  assert.match(pkg.scripts["deploy:local"], /scripts\/deploy-local\.ps1/);
});

test("建置：scripts 與 CI 設定裡沒有 cargo build", () => {
  const files = [
    ...walk("scripts", () => true),
    ...walk(".github", (rel) => /\.ya?ml$/.test(rel)),
  ];
  assert.ok(files.length >= 10, `只掃到 ${files.length} 個檔案`);
  for (const rel of files) {
    const hit = codeLines(read(rel)).find((line) => /cargo\s+build/.test(line));
    assert.equal(hit, undefined, `${rel} 直接跑 cargo build：${hit}`);
  }
});

test("建置：release 沒開 custom-protocol 的編譯期防呆還在", () => {
  const buildRs = read("src-tauri/build.rs");
  assert.match(buildRs, /tauri_build::is_dev\(\)/);
  assert.match(buildRs, /panic!/);
  assert.match(read("src-tauri/src/lib.rs"), /Release builds MUST enable `tauri\/custom-protocol`/);
});

const launchScanFiles = [
  ...walk("scripts", () => true),
  ...walk("server", (rel) => rel.endsWith(".mjs") && !isTestFile(rel)),
];

test("啟動：scripts 與伺服器不建立 Windows 排程工作", () => {
  assert.ok(launchScanFiles.length >= 30, `只掃到 ${launchScanFiles.length} 個檔案`);
  for (const rel of [...launchScanFiles, "package.json"]) {
    const hit = codeLines(read(rel)).find((line) => /Register-ScheduledTask|New-ScheduledTask|schtasks/i.test(line));
    assert.equal(hit, undefined, `${rel} 建立排程工作：${hit}`);
  }
});

test("啟動：沒有任何一行會啟動 t3-deskcat.exe，部署腳本不啟動任何程式", () => {
  const launcher = /Start-Process|Invoke-Item|explorer|\bspawn\w*\(|\bexec\w*\(|^\s*&\s|\bstart\s/i;
  for (const rel of launchScanFiles) {
    for (const line of codeLines(read(rel))) {
      if (!/t3-deskcat\.exe/i.test(line)) continue;
      assert.ok(!launcher.test(line), `${rel} 可能會啟動 exe：${line.trim()}`);
    }
  }
  // 部署腳本把 exe 路徑放在變數裡，逐行比對抓不到 `& $destExe`，所以另外限制：
  // 整份腳本不用 Start-Process／Invoke-Item，`&` 只准呼叫 npm。
  const deploy = codeLines(read("scripts/deploy-local.ps1"));
  assert.ok(deploy.length >= 40, "部署腳本內容過短，可能讀錯檔");
  for (const line of deploy) {
    assert.ok(!/Start-Process|Invoke-Item/i.test(line), `deploy-local.ps1 不可以啟動程式：${line.trim()}`);
    if (/^\s*&\s/.test(line)) assert.match(line, /^\s*&\s+npm\s/, `deploy-local.ps1 的 & 只准呼叫 npm：${line.trim()}`);
  }
});

// ---------- 文件與腳本對得上（AGENTS.md 第 3、4 條） ----------

const agents = read("AGENTS.md");

test("文件：AGENTS.md 提到的 npm run 指令與檔案路徑都存在", () => {
  const scripts = [...new Set([...agents.matchAll(/npm run ([a-z][a-z0-9:-]*)/g)].map((m) => m[1]))];
  assert.ok(scripts.length >= 5, `只掃到 ${scripts.length} 個 npm run`);
  for (const name of scripts) assert.ok(name in pkg.scripts, `AGENTS.md 提到 npm run ${name}，package.json 沒有`);
  const paths = [...new Set([...agents.matchAll(/`((?:scripts|server|src|src-tauri|shared)\/[A-Za-z0-9_.\/-]+\.[a-z0-9]+)`/g)].map((m) => m[1]))];
  assert.ok(paths.length >= 3, `只掃到 ${paths.length} 個路徑`);
  for (const rel of paths) assert.ok(existsSync(join(ROOT, rel)), `AGENTS.md 提到 ${rel}，檔案不存在`);
});

test("文件：AGENTS.md 用來判斷部署成敗的兩句話，部署腳本真的會印", () => {
  const deploy = read("scripts/deploy-local.ps1");
  for (const phrase of ["DEPLOY FAILED", "Deployed and verified successfully"]) {
    assert.ok(agents.includes(phrase), `AGENTS.md 應該提到「${phrase}」`);
    assert.ok(deploy.includes(phrase), `deploy-local.ps1 應該會印「${phrase}」`);
  }
  // 失敗走 catch：印 DEPLOY FAILED、把結束碼設成 1，最後以它結束。
  assert.match(deploy, /DEPLOY FAILED[\s\S]*\$exitCode = 1[\s\S]*\bexit \$exitCode\b/, "部署失敗要以非 0 結束");
});

// ---------- 測試本身不能是假綠燈 ----------

const testFiles = walk("", isTestFile);

test("測試：所有測試檔都在 npm test 會跑的 server/ 底下", () => {
  assert.equal(pkg.scripts.test, 'node --test "server/**/*.test.mjs"');
  assert.ok(testFiles.length >= 20, `只掃到 ${testFiles.length} 個測試檔`);
  assert.deepEqual(testFiles.filter((rel) => !rel.startsWith("server/")), []);
});

test("測試：沒有 only、todo；skip 只准列名的環境條件", () => {
  // 這兩處是「這台機器沒有該環境就略過」，不是把壞掉的測試關掉。
  const allowedSkips = {
    "server/cockpit.test.mjs": 1, // 找不到 OmniKit 倉庫目錄時略過真實 Python 往返
    "server/dispositions.test.mjs": 1, // 這台機器沒有 Tailscale IPv4 時略過真實對端測試
  };
  const marker = /\b(?:test|it|describe|suite|t)\.(?:skip|only|todo)\(|\{\s*(?:skip|only|todo)\s*:/g;
  const found = {};
  for (const rel of testFiles) {
    const hits = [...read(rel).matchAll(marker)];
    if (!hits.length) continue;
    for (const hit of hits) assert.ok(/skip/.test(hit[0]), `${rel} 不可以用 ${hit[0]}`);
    found[rel] = hits.length;
  }
  assert.deepEqual(found, allowedSkips);
});

// ---------- 不留沒在用的東西 ----------

/** import 進來卻沒用到的名字。名字只出現在註解或字串裡也會被當成有用到，所以只會漏報、不會誤報。 */
function unusedImports(source) {
  const names = [];
  const rest = source.replace(/^import\s+([^;'"]*?)\s+from\s*["'][^"']+["'];?/gms, (_, clause) => {
    const braces = /\{([^}]*)\}/.exec(clause);
    const head = clause.replace(/\{[^}]*\}/, "");
    for (const part of head.split(",")) {
      const name = part.trim().replace(/^\*\s+as\s+/, "");
      if (name) names.push(name);
    }
    for (const part of braces ? braces[1].split(",") : []) {
      const name = part.trim().split(/\s+as\s+/).pop();
      if (name) names.push(name);
    }
    return "";
  });
  return names.filter((name) => !new RegExp("(?<![\\w$])" + name.replace(/\$/g, "\\$") + "(?![\\w$])").test(rest));
}

test("整潔：檢查器本身抓得到沒用到的匯入", () => {
  const sample = 'import a, { b, c as d } from "x";\nimport * as ns from "y";\nimport {\n  e,\n  f,\n} from "z";\nconsole.log(a, d, f);\n';
  assert.deepEqual(unusedImports(sample), ["b", "ns", "e"]);
});

test("整潔：server、shared、scripts 的 .mjs 沒有沒用到的匯入", () => {
  const files = ["server", "shared", "scripts"].flatMap((dir) => walk(dir, (rel) => rel.endsWith(".mjs")));
  assert.ok(files.length >= 40, `只掃到 ${files.length} 個檔案`);
  const unused = files.flatMap((rel) => unusedImports(read(rel)).map((name) => `${rel}: ${name}`));
  assert.deepEqual(unused, []);
});

test("整潔：TypeScript 開著未使用檢查（npm run build 的 tsc 會擋）", () => {
  const { compilerOptions } = JSON.parse(read("tsconfig.json"));
  assert.equal(compilerOptions.strict, true);
  assert.equal(compilerOptions.noUnusedLocals, true);
  assert.equal(compilerOptions.noUnusedParameters, true);
  assert.match(pkg.scripts.build, /^tsc && /);
});

// ---------- 金鑰不進版控 ----------

test("金鑰：受版控的文字檔裡沒有長得像真金鑰的字串", () => {
  const secretShapes = [
    /sk-ant-[A-Za-z0-9_-]{20,}/,
    /ghp_[A-Za-z0-9]{36}/,
    /github_pat_[A-Za-z0-9_]{40,}/,
    /AKIA[0-9A-Z]{16}/,
    /AIza[0-9A-Za-z_-]{35}/,
    /xox[bp]-[A-Za-z0-9-]{20,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  ];
  const textFile = /\.(mjs|ts|js|json|html|css|md|ps1|ya?ml|rs|toml|txt)$/;
  const files = walk("", (rel) => textFile.test(rel) && !/(^|\/)package-lock\.json$/.test(rel));
  assert.ok(files.length >= 100, `只掃到 ${files.length} 個檔案`);
  for (const rel of files) {
    const text = read(rel);
    for (const shape of secretShapes) assert.ok(!shape.test(text), `${rel} 有長得像金鑰的字串（${shape.source}）`);
  }
});
