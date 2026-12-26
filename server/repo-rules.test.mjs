// repo 規則的機器檢查。
// AGENTS.md 與交接檔裡反覆出現、原本只靠人記得的規則，改成每次 `npm test`（CI 也跑）都會檢查的斷言。
// 每一條都只讀 repo 內的檔案，不碰網路、不啟動任何程式（只跑 `git ls-files` 取得檔案清單）。
// 程式碼一律用 TypeScript 的語法樹讀，註解、字串與模板字串裡的內容不會被當成程式碼。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

// ---------------------------------------------------------------- 檔案清單

const SKIP_DIRS = new Set(["node_modules", "dist", "target", "gen"]);

/** 沒有 git 時的退路：走訪目錄，跳過點開頭的目錄（.git、.playwright-cli…，.github 除外）與建置產物。 */
function walkFiles(root) {
  const out = [];
  const visit = (rel) => {
    for (const name of readdirSync(join(root, rel))) {
      const child = rel ? `${rel}/${name}` : name;
      if (statSync(join(root, child)).isDirectory()) {
        if (SKIP_DIRS.has(name) || (name.startsWith(".") && name !== ".github")) continue;
        visit(child);
      } else out.push(child);
    }
  };
  visit("");
  return out.sort();
}

/**
 * 在 `cwd` 跑 git。拿掉所有 `GIT_` 開頭的環境變數：在 git hook 裡跑 `npm test` 時，
 * `GIT_DIR`、`GIT_INDEX_FILE` 這類變數會讓 git 改去操作別的 repo。
 */
function git(args, cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
}

/**
 * repo 會提交的檔案：已追蹤的加上沒被 .gitignore 忽略的新檔（相對路徑、正斜線）。
 * 只認 repo 裡的 .gitignore，不吃個人的全域忽略清單（core.excludesFile）和 .git/info/exclude，結果才不會因機器而異。
 * `root` 不是 repo 根目錄（例如沒有 .git 的複本放在別的 repo 底下）或沒有 git 時，改成走訪目錄。
 */
function listFiles(root) {
  let listed;
  try {
    if (git(["rev-parse", "--show-prefix"], root).trim() !== "") return walkFiles(root);
    listed = git(["ls-files", "-z", "--cached", "--others", "--exclude-per-directory=.gitignore"], root);
  } catch {
    return walkFiles(root);
  }
  return [...new Set(listed.split("\0").filter(Boolean))].filter((rel) => existsSync(join(root, rel))).sort();
}

const HAS_GIT = (() => {
  try {
    git(["--version"], ROOT);
    return true;
  } catch {
    return false;
  }
})();

const ALL_FILES = listFiles(ROOT);
/** `dir` 底下（或整個 repo，dir 為 ""）符合條件的檔案。 */
const files = (dir, keep = () => true) => ALL_FILES.filter((rel) => (dir === "" || rel.startsWith(`${dir}/`)) && keep(rel));

const isTestFile = (rel) => /\.test\.mjs$/.test(rel);
/** 去掉整行註解（`//`、`#`、` * `），避免「說明不要這樣做」的註解被當成違規。用在 PowerShell、YAML 這類沒有語法樹的檔案。 */
const codeLines = (text) => text.split(/\r?\n/).filter((line) => !/^\s*(\/\/|#|\*|\/\*)/.test(line));

// ---------------------------------------------------------------- 語法樹工具

function parse(source, name = "x.mjs") {
  return ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, name.endsWith(".ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
}

function eachNode(node, visit) {
  visit(node);
  ts.forEachChild(node, (child) => eachNode(child, visit));
}

const stringValue = (node) => (node && ts.isStringLiteralLike(node) ? node.text : null);

/** 叫 `fnName` 的函式（函式宣告、方法，或指定給同名變數的函式）。 */
function functionsNamed(sf, fnName) {
  const out = [];
  eachNode(sf, (node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.name?.text === fnName) out.push(node);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === fnName &&
      node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) out.push(node.initializer);
  });
  return out;
}

/** `fnName` 函式裡 `cmd === "xxx"`（或反過來寫）的指令名稱；同一檔其他函式裡的 `cmd` 是別的東西，不算。 */
function comparedCommands(source, name, fnName) {
  const scopes = functionsNamed(parse(source, name), fnName);
  if (!scopes.length) throw new Error(`${name} 裡找不到 ${fnName}`);
  const out = new Set();
  for (const scope of scopes) {
    eachNode(scope, (node) => {
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return;
      for (const [id, lit] of [[node.left, node.right], [node.right, node.left]]) {
        const value = stringValue(lit);
        if (ts.isIdentifier(id) && id.text === "cmd" && value) out.add(value);
      }
    });
  }
  return out;
}

const COMMAND_NAME = /^[a-z0-9_]+$/;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** `texts` 裡有沒有提到指令：前後不能接英數或底線（`/api/invoke/get_snapshot`、"get_snapshot" 都算，get_snapshot_x 不算）。 */
const mentionedIn = (texts, cmd) => {
  const pattern = new RegExp(`(?<![a-z0-9_])${escapeRegExp(cmd)}(?![a-z0-9_])`);
  return texts.some((text) => pattern.test(text));
};

/** 前端用 `invoke("xxx")`、`call("xxx")` 呼叫的指令；`obj.call("xxx")` 這種屬性呼叫不算。 */
function invokedCommands(source, name) {
  const out = new Set();
  eachNode(parse(source, name), (node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return;
    if (node.expression.text !== "invoke" && node.expression.text !== "call") return;
    const value = stringValue(node.arguments[0]);
    if (value) out.add(value);
  });
  return out;
}

/** 檔案裡所有字串（含模板字串的每一段）的內容。 */
function stringTexts(source, name) {
  const out = [];
  eachNode(parse(source, name), (node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) out.push(node.text);
  });
  return out;
}

const sortedArray = (set) => [...set].sort();

// ---------------------------------------------------------------- 指令接線：前端、橋接層、伺服器三邊要對得起來

const serverCommands = sortedArray(comparedCommands(read("server/index.mjs"), "index.mjs", "handleInvoke"));
const frontendFiles = files("src", (rel) => rel.endsWith(".ts"));
const frontendCommands = sortedArray(new Set(frontendFiles.flatMap((rel) => [...invokedCommands(read(rel), rel)])));

// 只存在於 Tauri 桌面殼（寵物視窗）的指令；Web 版伺服器本來就不處理。
const TAURI_ONLY_COMMANDS = ["hide_bubble", "save_pet_position", "show_bubble", "toggle_panel"];

// 伺服器有處理、但 repo 內（前端、頁面、scripts）沒有任何呼叫者的指令。
// 新增指令請接上呼叫端；真的要留一個沒人呼叫的指令，在這裡寫明原因。
const COMMANDS_WITHOUT_CALLER = {
  launch_agy_profile_login: "Tauri 版有同名指令；Web 版面板目前走 agy_connect_* 流程，沒有按鈕會呼叫它",
  scan_auto_relay_now: "自動接力的手動掃描入口，面板沒有對應按鈕",
};

test("指令接線：檢查器只認程式碼，不認註解、字串與屬性呼叫", () => {
  const server = [
    'function launchLogin(cmd) { if (cmd === "claude auth login") {} }',
    "async function handleInvoke(cmd, args) {",
    '  if (cmd === "real_one") {}',
    '  if ("flipped" === cmd) {}',
    '  // if (cmd === "in_comment") {}',
    '  const s = `cmd === "in_template"`;',
    '  if (other === "not_cmd") {}',
    '  if (cmd === "claude (v2") {}',
    "}",
  ].join("\n");
  // 只看 handleInvoke 裡的；名稱格式不對的照樣列出來，交給下面的格式檢查擋。
  assert.deepEqual(sortedArray(comparedCommands(server, "s.mjs", "handleInvoke")), ["claude (v2", "flipped", "real_one"]);
  assert.deepEqual(sortedArray(comparedCommands("const call = async (cmd) => cmd === \"x_1\";", "c.ts", "call")), ["x_1"]);
  assert.throws(() => comparedCommands(server, "s.mjs", "dispatch"), /找不到 dispatch/);
  // 指令名稱照字面比對，不當成正規表示式。
  assert.equal(mentionedIn(["/api/invoke/get_snapshot"], "get_snapshot"), true);
  assert.equal(mentionedIn(['"get_snapshot_x"'], "get_snapshot"), false);
  assert.equal(mentionedIn(["axb"], "a.b"), false);
  assert.equal(mentionedIn(["run claude (v2 now"], "claude (v2"), true);
  const front = [
    'invoke("a_cmd");',
    'call<Foo>("b_cmd", { x: 1 });',
    'String.prototype.trim.call("hello_world");',
    'api.invoke("c_cmd");',
    '// invoke("in_comment");',
    'const t = `invoke("in_template")`;',
    'invoke(name);',
  ].join("\n");
  assert.deepEqual(sortedArray(invokedCommands(front, "f.ts")), ["a_cmd", "b_cmd"]);
  assert.deepEqual(stringTexts('// "no"\nconst a = "x" + `y${b}z`;', "s.mjs"), ["x", "y", "z"]);
});

test("指令接線：伺服器掃得到指令，前端也掃得到呼叫（確認這組檢查不是空轉）", () => {
  assert.ok(serverCommands.length >= 40, `伺服器指令只掃到 ${serverCommands.length} 個`);
  assert.ok(frontendCommands.length >= 40, `前端呼叫只掃到 ${frontendCommands.length} 個`);
  for (const known of ["get_snapshot", "update_settings", "set_omnikit_disposition"]) {
    assert.ok(serverCommands.includes(known), `伺服器應該有 ${known}`);
    assert.ok(frontendCommands.includes(known), `前端應該會呼叫 ${known}`);
  }
  // 指令名稱對應 Tauri 的 Rust 函式名，只會有小寫英數與底線。
  assert.deepEqual([...serverCommands, ...frontendCommands].filter((cmd) => !COMMAND_NAME.test(cmd)), []);
});

test("指令接線：前端呼叫的指令伺服器都有處理，只在 Tauri 殼內的要列名", () => {
  const unhandled = frontendCommands.filter((cmd) => !serverCommands.includes(cmd));
  assert.deepEqual(unhandled, TAURI_ONLY_COMMANDS);
});

test("指令接線：橋接層點名的指令（特殊處理、帶動作權杖）伺服器都有處理", () => {
  const named = sortedArray(comparedCommands(read("src/bridge.ts"), "bridge.ts", "call"));
  assert.ok(named.length >= 8, `橋接層只掃到 ${named.length} 個指令`);
  assert.deepEqual(named.filter((cmd) => !serverCommands.includes(cmd)), []);
});

test("指令接線：伺服器處理的指令都有呼叫者，沒有的要列名並寫原因", () => {
  // TypeScript 與 .mjs 只看字串內容；HTML、PowerShell 去掉註解後看全文。
  const texts = [
    ...[...frontendFiles, ...files("scripts", (rel) => rel.endsWith(".mjs"))].flatMap((rel) => stringTexts(read(rel), rel)),
    ...files("", (rel) => /^[^/]+\.html$/.test(rel)).map((rel) => read(rel).replace(/<!--[\s\S]*?-->/g, "")),
    ...files("scripts", (rel) => rel.endsWith(".ps1")).map((rel) => codeLines(read(rel).replace(/<#[\s\S]*?#>/g, "")).join("\n")),
  ];
  const orphans = serverCommands.filter((cmd) => !mentionedIn(texts, cmd));
  assert.deepEqual(orphans, Object.keys(COMMANDS_WITHOUT_CALLER).sort());
});

// ---------------------------------------------------------------- 建置與啟動（AGENTS.md 第 1、2 條）

const pkg = JSON.parse(read("package.json"));

test("建置：npm scripts 不直接跑 cargo build，build:exe 走 tauri build --no-bundle", () => {
  for (const [name, command] of Object.entries(pkg.scripts)) {
    assert.ok(!/cargo\s+build/.test(command), `npm script ${name} 不可以直接跑 cargo build`);
  }
  assert.equal(pkg.scripts["build:exe"], "tauri build --no-bundle");
  assert.match(pkg.scripts["deploy:local"], /scripts\/deploy-local\.ps1/);
});

test("建置：scripts 與 CI 設定裡沒有 cargo build", () => {
  const scanned = [...files("scripts"), ...files(".github", (rel) => /\.ya?ml$/.test(rel))];
  assert.ok(scanned.length >= 10, `只掃到 ${scanned.length} 個檔案`);
  for (const rel of scanned) {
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

const launchScanFiles = [...files("scripts"), ...files("server", (rel) => rel.endsWith(".mjs") && !isTestFile(rel))];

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

test("啟動：固定獨立啟動腳本接線完整，npm run hud 與 open-web-app 不直接 Start-Process 啟動常駐桌寵", () => {
  assert.match(pkg.scripts.hud, /scripts\/launch-hud-detached\.ps1/, "package.json 的 hud 必須指向 scripts/launch-hud-detached.ps1");
  assert.doesNotMatch(pkg.scripts.hud, /deskcat-hud\.ps1/, "package.json 的 hud 不可以直接啟動 deskcat-hud.ps1");
  assert.ok(agents.includes("scripts/launch-hud-detached.ps1"), "AGENTS.md 必須明寫固定啟動腳本 scripts/launch-hud-detached.ps1");
  assert.ok(existsSync(join(ROOT, "scripts/lib/detached-launch.ps1")), "必須存在無頂層 param() 的共用 helper scripts/lib/detached-launch.ps1");
  const openWebApp = codeLines(read("scripts/open-web-app.ps1")).join("\n");
  assert.match(openWebApp, /launch-hud-detached\.ps1/, "open-web-app.ps1 應改由 launch-hud-detached.ps1 獨立啟動");
  assert.match(openWebApp, /lib\\detached-launch\.ps1/, "open-web-app.ps1 無開機捷徑分支應 dot-source lib\\detached-launch.ps1");
  assert.doesNotMatch(openWebApp, /Start-Process[^\r\n]*conhost/i, "open-web-app.ps1 不應直接 Start-Process conhost 啟動 server");
});

// ---------------------------------------------------------------- 文件與腳本對得上（AGENTS.md 第 3、4 條）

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

// ---------------------------------------------------------------- 測試本身不能是假綠燈

test("檔案清單：只認 repo 的 .gitignore；不是 repo 根目錄或沒有 git 時走訪目錄、跳過點開頭的目錄", () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-rules-"));
  try {
    for (const [rel, text] of [
      [".gitignore", ".playwright-cli/\n*.log\n"],
      [".playwright-cli/snap.test.mjs", "x"],
      [".github/workflows/ci.yml", "x"],
      ["server/a.test.mjs", "x"],
      ["notes.log", "x"],
      ["node_modules/p/index.js", "x"],
    ]) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    const walked = [".github/workflows/ci.yml", ".gitignore", "notes.log", "server/a.test.mjs"];
    assert.deepEqual(walkFiles(dir), walked);
    // 還不是 repo（暫存目錄就算位在別的 repo 底下，也不是那個 repo 的根目錄）：走訪目錄。
    assert.deepEqual(listFiles(dir), walked);
    if (HAS_GIT) {
      git(["init", "-q"], dir);
      // .gitignore 沒寫 node_modules/，所以它算；個人全域忽略清單裡寫了也一樣算。
      assert.deepEqual(listFiles(dir), [".github/workflows/ci.yml", ".gitignore", "node_modules/p/index.js", "server/a.test.mjs"]);
      // repo 裡的子目錄不是根目錄：走訪那個子目錄。
      assert.deepEqual(listFiles(join(dir, "server")), ["a.test.mjs"]);
    } else {
      // 沒有 git：整個 repo 的清單就是走訪的結果。
      assert.deepEqual(ALL_FILES, walkFiles(ROOT));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // 這個 repo 的清單裡沒有被忽略的目錄。
  assert.deepEqual(ALL_FILES.filter((rel) => /^(node_modules|dist|\.playwright-cli|src-tauri\/(target|gen))\//.test(rel)), []);
});

const TEST_FNS = new Set(["test", "it", "describe", "suite"]);
const MARKERS = new Set(["skip", "only", "todo"]);

/** 這個檔從 node:test 匯入的測試函式叫什麼：預設匯入、具名匯入（含 `as` 改名），以及 `* as` 命名空間。 */
function nodeTestImports(sf) {
  const fns = new Set();
  const namespaces = new Set();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || stringValue(statement.moduleSpecifier) !== "node:test") continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) fns.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (TEST_FNS.has(imported) || imported === "default") fns.add(el.name.text);
      }
    }
  }
  return { fns, namespaces };
}

/**
 * 測試檔裡的 skip／only／todo。只認從 node:test 匯入的測試函式：
 * `test.only(...)`、`test(..., { skip })`、測試函式裡的 `t.skip()`、`t.todo()`，
 * 以及子測試 `t.test(..., { skip })`、`t.test.only(...)` 和子測試函式裡的 `st.skip()`。
 * 資料物件、註解、沒從 node:test 匯入的同名變數（例如迴圈變數 `it`）都不算。
 * 已知不處理：區域變數遮蔽匯入的名稱、把測試函式先存進別的變數再呼叫。
 */
function testMarkers(source, name) {
  const sf = parse(source, name);
  const { fns, namespaces } = nodeTestImports(sf);
  const found = [];
  const handled = new Set();
  const isName = (node, names) => ts.isIdentifier(node) && names.has(node.text);
  /** `test`、`ns.test` 這類註冊測試的函式，回傳顯示用的名稱。 */
  const testFn = (node) => {
    if (isName(node, fns)) return node.text;
    if (ts.isPropertyAccessExpression(node) && isName(node.expression, namespaces) && TEST_FNS.has(node.name.text)) {
      return `${node.expression.text}.${node.name.text}`;
    }
    return null;
  };
  const markOptions = (args) => {
    for (const arg of args) {
      if (!ts.isObjectLiteralExpression(arg)) continue;
      for (const prop of arg.properties) {
        const key = prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)) ? prop.name.text : null;
        if (key && MARKERS.has(key)) found.push(`{ ${key} }`);
      }
    }
  };
  /** 一個註冊測試的呼叫：`.skip()` 這類變體、選項物件，以及測試函式裡用第一個參數（TestContext）做的事。 */
  const register = (call, label) => {
    if (handled.has(call)) return;
    handled.add(call);
    if (label) found.push(label);
    markOptions(call.arguments);
    for (const fn of call.arguments) if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) markContext(fn);
  };
  const markContext = (fn) => {
    const first = fn.parameters[0]?.name;
    if (!first || !ts.isIdentifier(first)) return;
    const ctx = new Set([first.text]);
    eachNode(fn.body, (node) => {
      if (!ts.isCallExpression(node) || handled.has(node) || !ts.isPropertyAccessExpression(node.expression)) return;
      const { expression: target, name: { text: method } } = node.expression;
      if (isName(target, ctx) && MARKERS.has(method)) {
        handled.add(node);
        found.push(`${first.text}.${method}()`);
      } else if (isName(target, ctx) && method === "test") {
        register(node, null);
      } else if (ts.isPropertyAccessExpression(target) && isName(target.expression, ctx) && target.name.text === "test" && MARKERS.has(method)) {
        register(node, `${first.text}.test.${method}()`);
      }
    });
  };
  eachNode(sf, (node) => {
    if (!ts.isCallExpression(node) || handled.has(node)) return;
    const callee = node.expression;
    if (testFn(callee)) return register(node, null);
    if (ts.isPropertyAccessExpression(callee) && MARKERS.has(callee.name.text)) {
      const base = testFn(callee.expression);
      if (base) register(node, `${base}.${callee.name.text}()`);
    }
  });
  return found;
}

test("測試：檢查器抓得到 skip／only／todo，資料物件與註解不算", () => {
  const sample = [
    'import test, { describe as group, it } from "node:test";',
    "// 不要用 test.skip()",
    'test("a", { skip: "沒有環境" }, () => {});',
    'test.only("b", () => {});',
    'group.todo("c");',
    'test("d", (t) => { if (x) t.skip("沒有環境"); const s = { todo: 0, skip: 1 }; list.skip(3); });',
    'it("e", { only: true }, async (ctx) => { ctx.todo(); });',
    'const page = { skip: 0, limit: 10 };',
    'const text = `test.only("f")`;',
  ].join("\n");
  assert.deepEqual(testMarkers(sample, "x.test.mjs"), ["{ skip }", "test.only()", "group.todo()", "t.skip()", "{ only }", "ctx.todo()"]);
  // 子測試：選項、`t.test.only()`、子測試函式裡的 `st.skip()`；`st.diagnostic()` 不算。
  const subtests = [
    'import { test } from "node:test";',
    'test("outer", async (t) => {',
    '  await t.test("s1", { skip: true }, () => {});',
    '  await t.test("s2", { only: true }, () => {});',
    '  await t.test("s3", { todo: "later" }, () => {});',
    '  await t.test("s4", (st) => { st.skip("bypass"); st.diagnostic("x"); });',
    '  await t.test.only("s5", async (st) => { await st.test("s6", (t) => { t.todo(); }); });',
    "});",
  ].join("\n");
  assert.deepEqual(testMarkers(subtests, "s.test.mjs"), ["{ skip }", "{ only }", "{ todo }", "st.skip()", "t.test.only()", "t.todo()"]);
  // 命名空間匯入。
  const namespaced = 'import * as nt from "node:test";\nnt.test.skip("a");\nnt.it("b", { todo: true });\nnt.mock.fn({ skip: 1 });';
  assert.deepEqual(testMarkers(namespaced, "n.test.mjs"), ["nt.test.skip()", "{ todo }"]);
  // 沒從 node:test 匯入的 it、describe、suite 是一般變數。
  const local = [
    'import { test } from "node:test";',
    'test("h", () => { for (const it of items) it.check({ todo: 0, done: 5 }); it.skip(2); describe.only({ skip: 1 }); });',
    "const suite = { skip() {} };",
    "suite.skip();",
  ].join("\n");
  assert.deepEqual(testMarkers(local, "l.test.mjs"), []);
  assert.deepEqual(testMarkers('test.only("x", () => {});', "none.test.mjs"), []);
});

const testFiles = files("", isTestFile);

test("測試：所有測試檔都在 npm test 會跑的 server/ 底下", () => {
  assert.equal(pkg.scripts.test, 'node --test "server/**/*.test.mjs"');
  assert.ok(testFiles.length >= 20, `只掃到 ${testFiles.length} 個測試檔`);
  assert.deepEqual(testFiles.filter((rel) => !rel.startsWith("server/")), []);
});

test("測試：沒有 only、todo；skip 只准列名的環境條件", () => {
  // 這兩處是「這台機器沒有該環境就略過」，不是把壞掉的測試關掉。
  const allowed = {
    "server/cockpit.test.mjs": ["t.skip()"], // 找不到 OmniKit 倉庫目錄時略過真實 Python 往返
    "server/dispositions.test.mjs": ["{ skip }"], // 這台機器沒有 Tailscale IPv4 時略過真實對端測試
  };
  const found = {};
  for (const rel of testFiles) {
    const hits = testMarkers(read(rel), rel);
    if (hits.length) found[rel] = hits;
  }
  assert.deepEqual(found, allowed);
});

// ---------------------------------------------------------------- 不留沒在用的東西

/** 引用的位置：屬性名稱（`obj.name`、`{ name: 1 }`、方法名稱）不算引用。 */
function isReference(node) {
  const parent = node.parent;
  if (!parent) return true;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) ||
    ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent)) && parent.name === node) return false;
  return true;
}

/** import 進來卻沒用到的名字。同名的區域變數也算用到，所以只會漏報、不會誤報。 */
function unusedImports(source, name = "x.mjs") {
  const sf = parse(source, name);
  const imported = [];
  const used = new Set();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) imported.push(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) imported.push(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) if (!el.isTypeOnly) imported.push(el.name.text);
  }
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    if (ts.isIdentifier(node) && isReference(node)) used.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return imported.filter((n) => !used.has(n));
}

test("整潔：檢查器本身抓得到沒用到的匯入，註解、字串與屬性名稱不算用到", () => {
  const sample = [
    'import a, { b, c as d } from "x";',
    'import * as ns from "y";',
    "import {",
    "  e, // 見 [P2-3 (v2",
    "  /* f 的說明 */ f,",
    "  g,",
    '} from "z";',
    'import { h } from "w"; // h',
    'const s = `',
    'import { inTemplate } from "./bar.mjs";',
    '${d}`;',
    "/*",
    'import { inBlock } from "./baz.mjs";',
    "*/",
    'console.log(a, s, f, obj.g, { g: 1 }, "h");',
  ].join("\n");
  assert.deepEqual(unusedImports(sample), ["b", "ns", "e", "g", "h"]);
});

test("整潔：server、shared、scripts 的 .mjs 沒有沒用到的匯入", () => {
  const scanned = ["server", "shared", "scripts"].flatMap((dir) => files(dir, (rel) => rel.endsWith(".mjs")));
  assert.ok(scanned.length >= 40, `只掃到 ${scanned.length} 個檔案`);
  const unused = scanned.flatMap((rel) => unusedImports(read(rel), rel).map((n) => `${rel}: ${n}`));
  assert.deepEqual(unused, []);
});

test("整潔：TypeScript 開著未使用檢查（npm run build 的 tsc 會擋）", () => {
  const { compilerOptions } = JSON.parse(read("tsconfig.json"));
  assert.equal(compilerOptions.strict, true);
  assert.equal(compilerOptions.noUnusedLocals, true);
  assert.equal(compilerOptions.noUnusedParameters, true);
  assert.match(pkg.scripts.build, /^tsc && /);
});

// ---------------------------------------------------------------- 金鑰不進版控

test("金鑰：會提交的文字檔裡沒有長得像真金鑰的字串", () => {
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
  const scanned = files("", (rel) => textFile.test(rel) && !/(^|\/)package-lock\.json$/.test(rel));
  assert.ok(scanned.length >= 100, `只掃到 ${scanned.length} 個檔案`);
  for (const rel of scanned) {
    const text = read(rel);
    for (const shape of secretShapes) assert.ok(!shape.test(text), `${rel} 有長得像金鑰的字串（${shape.source}）`);
  }
});
