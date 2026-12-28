# Kai 的 iPhone 額度提醒

草稿預設關閉。等採用這版後再設定。電腦上的桌寵要在線，iPhone 用行動網路即可，不必開桌寵頁面或連回家裡。

1. **開一個只有自己的 Discord 伺服器**，建私人文字頻道。只讓自己和下一步的機器人看，別邀其他人。Discord 會處理並保存訊息，伺服器管理員也能看到。鎖定畫面可設為解鎖後才顯示預覽。
2. **建立專用機器人**。[開發者後台](https://discord.com/developers/applications) → New Application → Bot → Reset Token。只在本機保管。到 Installation 選 Guild Install、bot，用安裝連結加到自己的伺服器。只給該頻道 View Channel 和 Send Messages，不給 Administrator，不需開 Message Content Intent。[官方步驟](https://docs.discord.com/developers/quick-start/getting-started)
3. **開通知並複製頻道 ID**。iPhone 允許 Discord 通知，該伺服器開 Mobile Push Notifications、頻道選 All Messages，取消靜音並檢查專注模式。在 Discord「進階」開發者模式開啟後，對頻道選 Copy Channel ID。[通知](https://support.discord.com/hc/en-us/articles/218892547--Mobile-Notifications-Settings-101) · [頻道 ID](https://support.discord.com/hc/en-us/articles/206346498-Where-can-I-find-my-User-Server-Message-ID)
4. **設定可傳送的別名**。桌寵開啟重置通知，為帳號填短別名。在 Windows 搜尋「編輯您帳戶的環境變數」，在使用者變數新增下列四項。不要把金鑰貼進聊天、專案或指令列。使用者環境變數會讓同一帳戶的程式讀到，外洩就到 Bot 重發。
5. **下次登入 Windows 後生效**。下一波補滿時，確認私人頻道和手機都收到。若要關閉，把 DESKCAT_PHONE_ENABLED 改為 0，下次登入後生效。這不會刪除頻道舊訊息。

| 使用者變數 | 由你填的值 |
| --- | --- |
| DESKCAT_DISCORD_CHANNEL | 第 3 步的純數字頻道 ID |
| DESKCAT_DISCORD_TOKEN | 第 2 步的 Bot Token，不加 Bot 前綴 |
| DESKCAT_PHONE_ALIASES | 例如 Kai,Anne,ava。只填核准對外顯示的人名，大小寫要相同，限 1–20 個文字、數字、空格或短橫線。未核准就顯示「帳號」 |
| DESKCAT_PHONE_ENABLED | 1 |

**怎麼判讀**　偵測後等 5 秒合併。從第一筆起算 90 秒內補進同一則，iPhone 鎖定畫面可能仍是第一版。預告和實際重置各一則，只有實測 100% 才寫「補滿」。勿擾時會延後，低額度警告只留在 Windows。Windows 操作中心的發送者是 Windows PowerShell。

**沒收到時**　看 %APPDATA%\t3-deskcat\deskcat-web.log 的 reset phone。accepted 代表 Discord 已接收，手機沒響先查靜音和專注模式。401 查金鑰，403 查權限，404 查頻道。逾時、429 和服務端錯誤最多重試三次，遵守限流等候時間，超過防重期限就停。stopped 或 expired 表示已停止嘗試。[訊息防重與更新](https://docs.discord.com/developers/resources/message) · [限流](https://docs.discord.com/developers/topics/rate-limits)
