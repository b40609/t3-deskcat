# Kai 的 iPhone 補滿通知

草稿尚未部署。等採用這版後再設定。手機預設關閉，桌寵運作時，確認額度從未滿變成 100% 才傳送。每個帳號一則，同次更新兩個時段一起滿只送一次。沒有手機預告或彙整清單。

1. **準備私人頻道**　在 Discord 建立只有自己管理的伺服器和私人文字頻道。關閉 @everyone 的「檢視頻道」，只開給自己和下一步的機器人。伺服器管理員仍可能看得到訊息。
2. **加入機器人**　在 [Discord Developer Portal](https://discord.com/developers/applications) 建立應用程式。在 Installation 選 Guild Install、Discord Provided Link，加入 bot scope。複製 Install Link 開啟，選 **Add to server**，選自己的伺服器並授權。回到該頻道權限，只讓機器人檢視頻道及傳送訊息，不開管理員。參考[官方安裝說明](https://docs.discord.com/developers/quick-start/getting-started)。
3. **填入桌機設定**　在 Discord 開啟開發者模式，右鍵私人頻道複製頻道 ID。在 Windows 搜尋「編輯您帳戶的環境變數」，新增下列使用者變數。金鑰只在自己的電腦填，不要貼到聊天、截圖或版本庫。

| 變數 | 值 |
| --- | --- |
| DESKCAT_PHONE_ENABLED | 1，改成 0 可停用 |
| DESKCAT_DISCORD_TOKEN | 由你在 Bot 頁取得的 Bot Token |
| DESKCAT_DISCORD_CHANNEL | 私人文字頻道 ID |
| DESKCAT_PHONE_ALIASES | 允許傳出的「顯示名稱」，例如 Kai,Anne,ava |

4. **核對名稱**　在桌寵「設定 → 通知」開啟「額度重設」。為每個帳號填寫「顯示名稱」，只用 1 到 20 個字母、中文字、數字、空格或短橫線。請用不含專案資訊的暱稱。未列入允許清單或格式不符時只會寫「有帳號補滿」。
5. **驗收**　在 iPhone 允許 Discord 通知，頻道設為所有訊息、開啟手機推播並取消靜音。在下次重新登入 Windows 且桌寵讀到新設定後，按桌機「設定 → 一般 → 進階 → 傳送手機測試通知」。確認私人頻道和手機鎖定畫面都有收到。Discord 接收成功只表示訊息進了頻道。

**沒收到時**　先看桌機面板。勿擾期間延後傳送，斷線或服務拒收會保留並重試。若顯示「回執待確認」，請直接核對私人頻道，長時間無法確認送達時會停止重送以避免重複。Windows 通知被關閉時，請自行檢查系統的 Windows PowerShell 通知權限，手機仍獨立運作。
