import { spawn } from "node:child_process";
import { join } from "node:path";

// Use the existing Windows PowerShell Start-menu identity. No shortcut or registry changes.
export function showToast(title, body, { tag = "", silent = false, checkOnly = false } = {}, launch = spawn) {
  const encoded = value => Buffer.from(value).toString("base64");
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$app = Get-StartApps | Where-Object { $_.AppID -eq '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe' } | Select-Object -First 1",
    "if (!$app) { exit 2 }",
    "$manager = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]",
    "$xml = $manager::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
    "$nodes = $xml.GetElementsByTagName('text')",
    ...[title, body].map((value, i) =>
      `$nodes.Item(${i}).InnerText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded(value)}'))`),
    "$toast = [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType=WindowsRuntime]::new($xml)",
    "$toast.Group = 'DeskCat'",
    ...(/^[a-f0-9]{16}$/.test(tag) ? [`$toast.Tag = '${tag}'`] : []),
    ...(silent ? ["$toast.SuppressPopup = $true"] : []),
    "$notifier = $manager::CreateToastNotifier($app.AppID)",
    "if ([string]::IsNullOrEmpty([string]$notifier.Setting)) { exit 2 }",
    "if ($notifier.Setting -ne 'Enabled') { exit 3 }",
    checkOnly ? "exit 0" : "$notifier.Show($toast)",
  ].join("; ");
  const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const child = launch(exe, ["-NoProfile", "-NonInteractive", "-STA", "-Command", ps],
      { stdio: "ignore", windowsHide: true, timeout: 12000 });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(Object.assign(new Error("toast exit " + code), {
      toastStatus: code === 3 ? "disabled" : code === 2 ? "missing" : "transport",
    })));
    child.unref();
  });
}

export function toastWarning(err) {
  if (err?.toastStatus === "disabled") return "Windows 通知被關閉。請到「設定 → 系統 → 通知 → Windows PowerShell」確認通知與通知中心權限。";
  if (err?.toastStatus === "missing") return "找不到 Windows PowerShell 的開始功能表識別碼，無法傳送 Windows 通知。";
  return "無法確認 Windows 通知狀態，請到進階設定重試。";
}
