const labels = { codex:"Codex", antigravity:"Gemini", claude:"Claude" };
const clock = new Intl.DateTimeFormat("zh-TW", { timeZone:"Asia/Taipei", month:"2-digit", day:"2-digit",
  hour:"2-digit", minute:"2-digit", hourCycle:"h23" });
const when = t => clock.format(t*1000).replace(/\s+/g," ");
const threshold = (n, fallback) => Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
const hours = (xs, defaults) => Array.isArray(xs)
  ? [...new Set(xs.filter(n => Number.isInteger(n) && n > 0 && n <= 168))].sort((a,b)=>a-b) : defaults;
const wk = label => label === "Wk" || label.endsWith(" Wk");
const short = label => label.endsWith("5h");
const windowName = label => label.replace("Wk","週額度");
const deadlineOf = r => r.latest_by ?? r.at ?? Infinity;

export function resetPlan(accounts, known, sources, now, previous, policy) {
  const config = previous?.reminders ?? {};
  const reminders = { minRemaining:threshold(config.minRemaining,15), announcedHours:hours(config.announcedHours,[1,3,12]),
    weeklyHours:hours(config.weeklyHours,[6,24]), shortHours:hours(config.shortHours,[]) };
  const upcoming_resets = [], notices = [], sourceStatus = {};
  for (const a of accounts) {
    const {provider,accountId} = a;
    const source = sources?.[provider];
    if (source) sourceStatus[provider] = source.status;
    const base = {provider,accountId, kind:"scheduled", source_url:null, source_level:"snapshot", confidence:"帳號快照"};
    const usable = w => !a.stale && w && (!w.resetAt || w.resetAt > now) ? w.remainingPercent : null;
    for (const w of a.windows) {
      if ((wk(w.label) || short(w.label)) && w.resetAt > now && !a.stale) upcoming_resets.push({
        ...base, window:w.label, at:w.resetAt, remainingPercent:usable(w) });
    }
    const manual = Date.parse(known[provider])/1000;
    const seeded = manual === Date.parse(policy.known[provider])/1000;
    // The initial Codex date must not revive an expired, cancelled or superseded report.
    const item = source?.item ?? (manual > now && !(source && seeded)
      ? {latest_by:manual,source_level:"manual",source_url:null,confidence:"手動預告"} : null);
    if (!item) continue;
    const confirmed = a.recentResets.some(e => e.label === "Wk" && e.after > e.before &&
      e.to >= (item.posted ?? manual-86400));
    if (confirmed) continue;
    const weekly = a.windows.find(w=>w.label==="Wk");
    const r = { ...base, kind:"announced", latest_by:item.latest_by, window:"Wk",
      source_url:item.source_url, source_level:item.source_level, confidence:item.confidence,
      scope:"是否含此帳號未確認", remainingPercent:usable(weekly),
      unavailable:item.source_level!=="manual" && source?.status==="讀不到" };
    upcoming_resets.push(r);
    if (!notices.some(n=>n.provider===provider)) notices.push({provider, url:item.source_url,
      level:item.source_level, latest:item.latest_by, text:item.latest_by ? "" : item.text });
    if (item.latest_by > now && item.latest_by <= now + policy.day && !r.unavailable) {
      a.announcedBy = item.latest_by;
      if (provider !== "claude") a.weeklyReserve = policy.announcedReserve;
    }
  }
  upcoming_resets.sort((a,b)=>deadlineOf(a)-deadlineOf(b));
  return { upcoming_resets, notices, sourceStatus, reminders };
}

export function describePlan(doc, previous, name, now, allowAlerts) {
  const { upcoming_resets:rows, reminders:cfg, notices, sourceStatus } = doc;
  const alerts = [], sent = {};
  const amount = r => r.remainingPercent == null ? "餘額不明" : "剩 " + r.remainingPercent + "%";
  const describe = r => name(r.accountId) + " " + windowName(r.window) + " " + amount(r);
  const due = r => "最晚 " + when(r.latest_by) + "，可能更早";
  const account = id => doc.accounts.find(a=>a.accountId===id);
  for (const r of rows) {
    const a = account(r.accountId);
    const announced = r.kind === "announced", t = deadlineOf(r);
    const key = [a.reminderId,r.kind,r.window,t].join("|");
    const last = previous?.reminded?.[key];
    const stages = announced ? cfg.announcedHours : wk(r.window) ? cfg.weeklyHours : cfg.shortHours;
    const stage = stages.find(h=> t-now <= h*3600) ?? (announced ? 999 : undefined);
    if (Number.isFinite(last)) sent[key] = last;
    if (!allowAlerts || r.unavailable || !Number.isFinite(t) || stage == null || last <= stage ||
        r.remainingPercent == null || r.remainingPercent <= 0 ||
        (r.remainingPercent < cfg.minRemaining && !(announced && last == null))) continue;
    const eligible = task => doc.recommendations[task].some(c=>c.accountId===r.accountId);
    const busy = r.provider==="codex" && doc.runningGpt >= doc.gptLimit && a.status==="可用";
    const advice = r.window.includes(" ") ? "先安排該模型可用的工作" : eligible("heavy") ? "現在可派重活" :
      busy ? "GPT 已達並行上限，空出名額再派重活" :
      eligible("normal") ? "可派一般工作" : eligible("small") ? "可派小修改" : "暫緩派工，先確認雙窗或並行限制";
    const time = announced ? due(r) + (r.source_level==="backup" ? "（備援來源）" : "") : when(t) + " 重置";
    const who = name(r.accountId);
    const prefix = who.startsWith(labels[r.provider]) ? "" : labels[r.provider] + " ";
    alerts.push([prefix + who + " " + windowName(r.window) + " 重置提醒",
      time + "，" + amount(r) + " 可能作廢，" + advice + (announced ? "。"+r.scope : "")]);
    sent[key] = stage;
  }
  for (const [k,v] of Object.entries(previous?.reminded ?? {})) {
    if (/^[0-9a-f]{24}\|(announced|scheduled)\|[\w ]{1,16}\|\d{10}(\.\d+)?$/.test(k) &&
      Number(k.split("|").pop()) > now && Number.isFinite(v)) sent[k] ??= v;
  }
  const next = rows.find(r=>r.kind==="scheduled");
  const countdown = next ? Math.ceil((next.at-now)/60) : 0;
  const left = m => (m>=1440 ? Math.floor(m/1440)+" 天 " : "") +
    (m>=60 ? Math.floor(m%1440/60)+" 小時 " : "") + m%60+" 分";
  const summary = next ? "固定重置倒數 "+left(countdown)+" · "+describe(next)+(next.remainingPercent ? " 未用將作廢" : "") : "";
  const noticesView = notices.map(n=>{
    const affected = rows.filter(r=>r.provider===n.provider && r.kind==="announced");
    const level = { backup:"備援來源",primary:"第一手",manual:"手動預告" }[n.level];
    const time = n.latest ? due(affected[0]) : "待確認";
    return { url:n.url, text:labels[n.provider]+" "+time+" · "+level+" · "+affected.map(describe).join("、")+
      "，可能作廢。是否含此帳號未確認"+(n.text ? "。原文 "+n.text : "") };
  });
  const errors = Object.entries(sourceStatus).filter(([,s])=>s!=="ok").map(([p,s])=>labels[p]+" 預告"+s).join(" · ");
  const fixed = rows.filter(r=>r.kind==="scheduled").map(r=>when(r.at)+" · "+describe(r)+" · 倒數 "+left(Math.ceil((r.at-now)/60)));
  return { alerts, reminded:sent, view:{summary,notices:noticesView,errors,fixed} };
}
