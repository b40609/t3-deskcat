# AGENTS.md — t3-deskcat

## 重開桌寵（鐵律：只用固定腳本）

- **啟動或重開桌寵（HUD 與 `:8765`）一律只用 `scripts/launch-hud-detached.ps1`**（或等效的 `npm run hud`）：
  ```powershell
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/launch-hud-detached.ps1
  ```
- **原因**：在 T3 Code 終端或任何受 Windows Job Object 控管的終端內直接執行 `Start-Process`、`conhost.exe --headless ...` 或 `powershell.exe -File scripts/deskcat-hud.ps1`，會讓 HUD 與 `:8765` 繼承呼叫者的 Job Object，導致 T3 Code 更新或關閉時桌寵一起被終止。
- **行為**：`scripts/launch-hud-detached.ps1` 一律經由現有桌面 `explorer.exe`（`SWC_DESKTOP` `ShellExecute`）開啟 `Startup\T3 DeskCat.lnk`；桌寵已經在跑時不會重複啟動；開完後會自動驗證 HUD 與 `:8765` 不在呼叫者的 Job 裡，若驗證失敗會明確說明原因並回傳非 0。
- **禁止**：不要直接跑 `Start-Process` 啟動 `deskcat-hud.ps1` 或 `node server/index.mjs` 來當常駐桌寵；也不要靠修改開機捷徑或建立 Windows 排程工作繞過。

## 本機建置與更新安裝檔（鐵律）

1. **禁止直接用 `cargo build --release` 編譯並複製執行檔**
   - Tauri v2 預設**不啟用** `tauri/custom-protocol`。直接跑 `cargo build --release` 編出來的 release binary 會連向 `devUrl`（`http://localhost:1420`），沒有開 Vite dev server 時打開會顯示 Edge WebView2 的「無法連線到此頁面 / `ERR_CONNECTION_REFUSED`」。
   - `src-tauri/build.rs` 與 `src-tauri/src/lib.rs` 已加入編譯期檢查，未啟用 `custom-protocol` 的 release 編譯會直接報錯中止。
   - **一律改用 `npm run deploy:local`**（會先清乾淨舊進程、執行 `npm run build:exe` = `tauri build --no-bundle` 重建前端 `dist/` 並以 `custom-protocol` 編譯嵌入資源、覆蓋 `%LOCALAPPDATA%\T3 DeskCat\t3-deskcat.exe` 並驗證 SHA256）。
   - 只想建置不安裝時跑 `npm run build:exe`。

2. **禁止在 agent 終端或工作排程器自動啟動 `t3-deskcat.exe`**
   - `npm run deploy:local` 只負責停止舊進程、建置嵌入資源、覆蓋 `%LOCALAPPDATA%\T3 DeskCat\t3-deskcat.exe` 並驗證 SHA256；部署完成後一律請使用者從桌面捷徑手動開啟。
   - 不要用 `Start-Process` 或 `explorer.exe <exe>` 啟動：2026-11-26 實測，前者被沙盒擋（存取被拒）；後者會另生一個留在終端 job 裡的 explorer，DeskCat 寫不了日誌、開不了手機連接埠，終端指令結束就被一起關掉，還可能佔住 `tauri-plugin-single-instance` 鎖讓使用者雙擊捷徑沒反應。
   - 不要透過 Windows 工作排程器（`Register-ScheduledTask` / `schtasks`）自動啟動：2026-11-27 00:19:35 實測，新建排程啟動剛編譯的無簽章 exe 會在 15 秒內觸發 Trend Micro Apex One 行為監控清理（`TSC_GENCLEAN`），直接中止進程、刪除排程工作並隔離安裝檔。
   - 2026-11-27 11:08 實測：即使改回純手動雙擊無簽章 `t3-deskcat.exe`（完全不碰工作排程器），一執行仍會被這台電腦的企業防毒刪除。**受企業防毒管制電腦一律走合規純簽章方案**：以官方已簽章 `node.exe` 跑 `npm run web`（`server/index.mjs`）提供 `127.0.0.1:8765` 與 Tailscale IP `8765` 面板＋`quota_v1.json`，並以 Windows 內建已簽章 `powershell.exe` + .NET WPF 跑無邊框置頂浮動 HUD（`scripts/deskcat-hud.ps1`）與 Edge App 模式面板（`scripts/open-web-app.ps1`）。

3. **完工定義：前端改動要附「使用者實際設定下」的截圖才算完成**
   - 動到面板、手機頁或系統匣外觀（`src/*.ts`、`src/*.css`、`*.html`、`tray_icon.rs` 等）時，完工回報必須附截圖路徑，截圖要用使用者實際的顯示設定（主題、版面、亮暗、數字顯示）。實際設定在 `%APPDATA%\t3-deskcat\settings.json`，每次現讀，不要沿用舊報告寫的組合（2026-11-27 實測，使用者用的是 `glass` + `classic` + `dark` + `remaining`，和前一晚報告寫的 `default` + `dense` 不同）。
   - 做法：`npm run build` 之後跑 `npm run shot -- --out <資料夾>`（`scripts/shot-panel.mjs`）。它會讀真實設定的顯示欄位（不帶帳號私人欄位），用固定的假帳號（可用、快用完、用完、閒置、異常）以 Chromium 截桌面面板與設定頁、以 WebKit iPhone 15 截手機頁，並印出 JSON 檢查結果：各列的 class 與顏色、排序、設定選單、橫向溢位 = 0、輸入框字級 >= 16px、可捲動、沒有 page error；任一項不過就 exit 1。要看別的組合用 `--set panelTheme=default --set panelLayout=dense`。
   - 排序或分級改動，回報要附 `shot` 輸出的排序結果（`desktopOrder`），並說明和預期的差異。
   - 沒附截圖與檢查輸出，只能寫「已實作，未驗證」，不能寫「完成」，也不能把畫面驗證標成「卡在使用者」：同一份 bundle 在本機就能截。使用者要拍板的只有「喜不喜歡」，不是「有沒有照規格出現」。
   - 截圖的限制要寫明：headless 沒有 Windows 的 DWM Acrylic 毛玻璃，背景是純色；系統匣圖示不在截圖範圍，改動要靠 `cargo test` 的 `tray_icon` 測試。
   - 部署：`npm run deploy:local` 任何一步失敗都會印 `DEPLOY FAILED` 並 exit 1；只有看到 `Deployed and verified successfully` 而且 exit 0 才能回報已部署。

4. **交付即落地：自動重建、雙端生效驗證與推送 GitHub（不需等使用者提醒）**
   - 凡改動前端（`src/`、`*.html`）或 Web 版服務（`server/`），宣布完成前一律主動完成以下全套收尾：
     1. 執行 `npm run build` 更新 `dist/`，跑完 `npm test`（若有改 `src-tauri/` 同步跑 `cargo test --manifest-path src-tauri/Cargo.toml --lib`）與第 3 條實際設定截圖檢查（`npm run shot`）。
        指揮台額度或待決處置有變更時，接著跑 `npm run shot:cockpit` 核對拒絕紀錄與慢載入互動，再在有 Tailscale 的發版機跑 `npm run journey:disposition`，用獨立資料驗證手機配對、寫入、回執與桌機同步。
     2. 立即讓**電腦端與手機端**生效：若本機正在執行 `node server/index.mjs` 且 `scripts/deskcat-hud.ps1` 保活中（且 HUD 不在呼叫者 Job 內），停止舊 `node` 進程讓 HUD 的 `Ensure-WebServer` 自動拉起獨立新進程（維持不中斷 HUD、不啟動無簽章 exe）；若 HUD 未在跑或需要重開 HUD，一律改用 `scripts/launch-hud-detached.ps1`（`npm run hud`），嚴禁在終端直接 `Start-Process`。
     3. 實測電腦端（`http://127.0.0.1:8765/panel.html`）與手機端（Tailscale `http://<tailscale-ip>:8765/panel.html`）實際伺服的 `panel-*.js` 與最新 `dist/panel.html` 一致，且 `POST /api/invoke/get_snapshot` 已有新 `buildId`（讓開著的電腦／手機頁自動熱重載）。
     4. 確認 repo git 身分後直接 `git commit` 並 `git push` 至 GitHub，完工回報附上 commit SHA、測試輸出、截圖路徑與電腦／手機雙端實測結果。
