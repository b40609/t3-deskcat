import { spawn } from "node:child_process";
import { join } from "node:path";

// Use the existing Windows PowerShell Start-menu identity. No shortcut or registry changes.
export function showToast(title, body, { tag = "", silent = false } = {}, launch = spawn) {
  const encoded = value => Buffer.from(value).toString("base64");
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$app = Get-StartApps | Where-Object { $_.AppID -like '*\\WindowsPowerShell\\v1.0\\powershell.exe' } | Select-Object -First 1",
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
    "if ($notifier.Setting -ne 'Enabled') { exit 3 }",
    "$notifier.Show($toast)",
  ].join("; ");
  const exe = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const child = launch(exe, ["-NoProfile", "-NonInteractive", "-STA", "-Command", ps],
      { stdio: "ignore", windowsHide: true, timeout: 12000 });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("toast exit " + code)));
    child.unref();
  });
}
