# 第一晚的單次額度檢查（草稿，未啟用）

這份 PR 沒有排程、核准檔或預設工作。腳本不會啟動模型。只有 T3 的定時觸發會先跑 Gate，退出碼 0 才會進入派工。手動立即執行及 webhook 不走這道檢查，請勿用來試跑。Gate 無法改選模型，也看不到 T3 最後送出的提示或實際使用的帳號。

## 核准之後才做的設定

1. 選定一件唯讀工作、固定工作代號、提示內容、驗收條件和當晚時段。確認這件事沒有在其他地方執行過或執行中。只允許回覆在該對話，停用其他觸發、重試與接力。若無法保證唯讀，僅給整理過的非敏感文字，不開放工具。
2. 在桌寵已產出的 `%APPDATA%\t3-deskcat\quota.json` 取兩個不同的 Codex `accountId` 和 `identity`，用 `quota_v1.json` 同一列的 `bindings.t3InstanceId` 核對 T3。確認兩者是獨立訂閱，設定目錄不同無法證明這件事。帳號選擇及驗證由操作者處理。不確定就不開。
3. 只在本機 `%APPDATA%\t3-deskcat\night-gate\approval.json` 保存一筆核准，使用 UTF-8 無 BOM。下例刻意無法放行。核准後才填入真值、兩個帳號和 Unix 秒數，工作狀態須為 `ready`，起迄最多相隔八小時。勿將實際資料放進版控。
4. 在本機 T3 的 Scheduled tasks 建立一次定時執行，指定同一個工作代號、已核准的提示、目標實例和 GPT 6.3 Astra high。Gate script 欄位使用下方命令，將路徑與兩個參數換成實際值。使用固定版本的絕對路徑。若切換到別的伺服器、未見欄位或無法固定帳號就停止。不要把 Gate 填在 AI 提示內。

```json
{
  "id": "report-01",
  "approved": false,
  "readOnly": true,
  "state": "draft",
  "from": 0,
  "until": 0,
  "independentAccountsVerified": false,
  "target": {"id": "", "identity": "", "instance": ""},
  "reserve": {"id": "", "identity": "", "instance": ""}
}
```

```bat
node "C:\path\to\t3-deskcat\scripts\night-gate.mjs" "report-01" "INSTANCE_ID"
```

## 何時跳過

- 兩份資料都必須是五分鐘內產出，相差最多 30 秒。帳號觀測不超過桌寵上限或 20 分鐘，取較短者。雙窗的餘額、讀取時間及未來重置時間須一致。沒有讀取登入檔、金鑰或網路的步驟。
- 不突破桌寵全域兩件限制。兩個指定帳號均須閒置、未封鎖，且均有相符的重活推薦。第一晚採保守假設，目標扣除桌寵估計成本後雙窗各至少留 50%，備用帳號也須各有 50%。桌寵若設定更高保留就沿用較高者。以目前重活預估 15 / 5 計，目標至少需 65% / 55%。預告一律不折抵。這些是試行門檻，無法保證實際用量或阻止同時有人另開工作。
- 同一工作永遠沿用同一代號。放行前以排他方式建立 `claim-工作代號.json`，並在同目錄的 `decisions.jsonl` 記錄時間、代號、原因。無法記錄就拒絕並輸出到 stderr。重複觸發只有第一次可能放行。這個保證限同一台機器、同一資料夾、經過 Gate 的執行。
- `allow` 只表示放行。即使後續 T3 中斷也保留占用紀錄，先查原對話和成果，不能改代號重派。遇到 `already-claimed` 查原紀錄，`load` 查並行數，`snapshot-stale` 等新資料，`target-*` 和 `reserve-*` 分別檢查工作與保留帳號。撤銷核准可將 `approved` 設為 false，已放行的工作無法靠 Gate 取消。

使用 `node --test server/night-gate.test.mjs` 執行假資料測試。測試隔離 APPDATA，包含跨程序同時觸發，不會建立 T3 排程。
