// 程式碼量盤點（前後用同一工具量）：cloc 2.6.0 計「程式碼行」（不含空行與註解）。
// 不算：測試（*.test.mjs、Rust #[cfg(test)] 無法由 cloc 拆出，另列說明）、dist/ 等生成檔、lock 檔、vendor、圖示、README／LICENSE、翻譯資料（src/locales/*.json）。
// 用法：node scripts/loc.mjs [--json]
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const EXCLUDE = /(\.test\.mjs$|^package-lock\.json$|^src-tauri\/Cargo\.lock$|^dist\/|^src-tauri\/(gen|icons|target)\/|\.(png|ico|icns|jpg|webp)$|^README|^LICENSE$|^src\/locales\/|^shared\/ranking-fixtures\.json$|^scripts\/perf-baseline\.json$)/;
const GROUPS = [
  ["前端 src/ + *.html", /^(src\/|[a-z]+\.html$)/],
  ["Node server/ + shared/", /^(server|shared)\//],
  ["Rust src-tauri/", /^src-tauri\//],
  ["scripts/", /^scripts\//],
  ["其他（設定、CI、文件規則）", /./],
];
const files = execFileSync("git", ["ls-files"], { cwd: repo, encoding: "utf8" }).split(/\r?\n/).filter((f) => f && !EXCLUDE.test(f));
// 直接用 node 跑 npm 內附的 npx-cli.js，不經 shell：暫存路徑（TEMP 可能含空白或 & 等字元）只會是單一參數，
// 不會被 cmd.exe 拆開或當成指令執行。
const nodeDir = dirname(process.execPath);
const npxCli = [
  join(nodeDir, "node_modules", "npm", "bin", "npx-cli.js"), // Windows 安裝版
  join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npx-cli.js"), // Linux／macOS
].find((p) => existsSync(p));
if (!npxCli) {
  console.error(`找不到 npm 內附的 npx-cli.js（node 在 ${nodeDir}）`);
  process.exit(1);
}
const dir = mkdtempSync(join(tmpdir(), "deskcat-loc-"));
const out = { tool: "cloc 2.6.0", files: files.length, groups: {}, total: 0 };
const rest = new Set(files);
let failed = false;
try {
for (const [name, re] of GROUPS) {
  const mine = [...rest].filter((f) => re.test(f));
  mine.forEach((f) => rest.delete(f));
  if (!mine.length) continue;
  const list = join(dir, `${Object.keys(out.groups).length}.txt`);
  writeFileSync(list, mine.join("\n"), "utf8");
  const r = spawnSync(process.execPath, [npxCli, "--yes", "cloc@2.6.0", `--list-file=${list}`, "--json", "--quiet"], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0 || !r.stdout.includes("{")) {
    console.error(`cloc 執行失敗（exit ${r.status}）：${String(r.stderr || r.error?.message || "").trim().slice(0, 300)}`);
    process.exitCode = 1; // 不用 process.exit：它會跳過下面的 finally，留下暫存目錄
    failed = true;
    break;
  }
  const j = JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
  const byLang = Object.fromEntries(Object.entries(j).filter(([k]) => k !== "header" && k !== "SUM").map(([k, v]) => [k, v.code]));
  out.groups[name] = { files: mine.length, code: j.SUM?.code ?? 0, byLang };
  out.total += j.SUM?.code ?? 0;
}
} finally {
  rmSync(dir, { recursive: true, force: true });
}
if (failed) {
  // 已印出原因
} else if (process.argv.includes("--json")) console.log(JSON.stringify(out, null, 2));
else {
  for (const [name, g] of Object.entries(out.groups)) console.log(`${String(g.code).padStart(7)}  ${name}（${g.files} 檔）  ${Object.entries(g.byLang).map(([k, v]) => `${k} ${v}`).join("、")}`);
  console.log(`${String(out.total).padStart(7)}  合計（${out.files} 檔，${out.tool}，程式碼行）`);
}
