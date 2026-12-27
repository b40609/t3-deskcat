const labels = { codex:"Codex", antigravity:"Gemini", claude:"Claude" };
const clock = new Intl.DateTimeFormat("zh-TW", { timeZone:"Asia/Taipei", month:"2-digit", day:"2-digit",
  hour:"2-digit", minute:"2-digit", hourCycle:"h23" });
const when = t => clock.format(t*1000).replace(/\s+/g," ");
const threshold = (n, fallback) => Number.isFinite(n) && n >= 0 && n <= 100 ? n : fallback;
const hours = (xs, defaults) => Array.isArray(xs)
  ? [...new Set(xs.filter(n => Number.isInteger(n) && n > 0 && n <= 168))].sort((a,b)=>a-b) : defaults;
const wk = label => label === "Wk" || label.startsWith("Wk ") || label.endsWith(" Wk");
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
    const base = {readAt:a.readAt, stale:a.stale,provider,accountId, kind:"scheduled", source_url:null, source_level:"snapshot", confidence:"帳號快照"};
    const usable = w => w && (!w.resetAt || w.resetAt > now) ? w.remainingPercent : null;
    for (const w of a.windows) {
      if ((wk(w.label) || short(w.label)) && w.resetAt > now) upcoming_resets.push({
        ...base, window:w.label, at:w.resetAt, remainingPercent:usable(w) });
    }
    const manual = Date.parse(known[provider])/1000;
    const item = manual>now ? {latest_by:manual,source_level:"manual",source_url:null,confidence:"手動預告"} : source?.item;
    if (!item || (item.latest_by!=null && item.latest_by<=now)) continue;
    // A percentage jump has no announcement ID. Only a standalone, confirmed
    // reset statement can be settled this way. Keep every ambiguous forecast
    // visible, but remove it from the account's dispatch inputs.
    const jumped = item.posted!=null && a.recentResets.some(e =>
      e.label==="Wk" && e.after>e.before && e.from>=item.posted && e.to>=item.posted);
    const uncertain = item.pending || item.confidence==="待確認" || item.state==="pending" ||
      item.posted>now || (item.source_level!=="manual" && source?.status==="待確認");
    if (jumped && !uncertain && item.singleEvent) continue;
    const pending = uncertain || jumped;
    const weekly = a.windows.find(w=>w.label==="Wk");
    const r = { ...base, kind:"announced", latest_by:item.latest_by, window:"Wk",
      source_url:item.source_url, source_level:item.source_level, confidence:pending?"待確認":item.confidence,
      scope:"是否含此帳號未確認", remainingPercent:usable(weekly),
      pending:!!pending, checked:pending ? source?.checked : source?.checked??item.posted,
      unavailable:item.source_level!=="manual" && source?.status==="讀不到" };
    upcoming_resets.push(r);
    if (!notices.some(n=>n.provider===provider)) notices.push({provider, url:item.source_url,
      level:item.source_level, latest:item.latest_by, text:item.latest_by ? "" : item.text });
    if (!r.pending && !r.unavailable && item.latest_by > now && item.latest_by <= now + policy.day) {
      a.announcedBy = item.latest_by;
    }
  }
  upcoming_resets.sort((a,b)=>deadlineOf(a)-deadlineOf(b));
  return { upcoming_resets, notices, sourceStatus, reminders };
}

export function describePlan(doc, previous, name, now, allowAlerts) {
  const { upcoming_resets:rows, reminders:cfg, notices, sourceStatus } = doc;
  const alerts = [], sent = {};
  const amount = r => r.remainingPercent == null ? "餘額不明" : "剩 " + r.remainingPercent + "%";
  const cache = r => (r.stale && r.readAt ? "（餘額上次讀到 "+when(r.readAt)+"）" : "") +
    (r.unavailable && r.checked ? "（來源上次讀到 "+when(r.checked)+"）" : "");
  const describe = r => name(r.accountId) + " " + windowName(r.window) + " " + amount(r)+cache(r);
  const due = r => "最晚 " + when(r.latest_by) + "，可能更早";
  const account = id => doc.accounts.find(a=>a.accountId===id);
  for (const r of rows) {
    const a = account(r.accountId);
    const announced = r.kind === "announced", t = deadlineOf(r);
    const prefixKey=[a.reminderId,r.kind,r.window,""].join("|");
    if (!Number.isFinite(t)) {
      const key="pending:"+r.source_url;
      if (allowAlerts && !sent[key] && !previous?.reminded?.[key])
        alerts.push([labels[r.provider]+" 有新預告，時間待確認",notices.find(n=>n.provider===r.provider).text+" "+r.source_url+cache(r)]);
      if (allowAlerts || previous?.reminded?.[key]) sent[key]=1;
      continue;
    }
    if (r.pending) continue;
    const prior=Object.keys(previous?.reminded??{}).find(k=>k.startsWith(prefixKey) &&
      (Math.abs(Number(k.slice(prefixKey.length))-t)<=(announced?0:600) ||
       (!announced && short(r.window) && Number(k.slice(prefixKey.length))>now)));
    const key=prefixKey+t;
    const last=previous?.reminded?.[prior];
    const stages = announced ? cfg.announcedHours : wk(r.window) ? cfg.weeklyHours : cfg.shortHours;
    const stage = stages.find(h=> t-now <= h*3600) ?? (announced ? 999 : undefined);
    if (Number.isFinite(last)) sent[key] = last;
    const eligible = task => doc.recommendations[task].find(c=>c.accountId===r.accountId);
    const heavy=eligible("heavy");
    const advice = a.blockReason ? a.status : a.stale ? "先更新額度再派工" : r.window.startsWith("3P") || r.window.startsWith("Argon") ?
      "先確認該模型雙窗" : heavy?.extra ? "這個帳號可以加派 1 件" :
      heavy && (!r.window.startsWith("Wk ") || r.remainingPercent>=a.weeklyReserve+doc.estimatedCost5hWeekly.heavy[1]) ?
      "現在可派重活"+(a.provider==="claude"?" "+(r.window.startsWith("Wk ")?r.window.slice(3):heavy.model):"") :
      eligible("normal") ? "可派一般工作" : eligible("small") ? "可派小修改" : "先確認餘額或換帳號";
    r.action=advice;
    if (!allowAlerts || stage==null || last<=stage || (!(announced && last==null) &&
        (!r.remainingPercent || r.remainingPercent<cfg.minRemaining))) continue;
    const time = announced ? due(r) + (r.source_level==="backup" ? "（備援來源）" : "") : when(t) + " 重置";
    const who = name(r.accountId);
    const prefix = who.startsWith(labels[r.provider]) ? "" : labels[r.provider] + " ";
    alerts.push([prefix + who + " " + windowName(r.window) + " 重置提醒",
      time + "，" + amount(r)+cache(r) + " 可能作廢，" + advice + (announced ? "。"+r.scope : "")]);
    sent[key] = stage;
  }
  for (const [k,v] of Object.entries(previous?.reminded ?? {})) {
    if (/^[0-9a-f]{24}\|(announced|scheduled)\|[\w ]{1,16}\|\d{10}(\.\d+)?$/.test(k) &&
      Number(k.split("|").pop()) > now && Number.isFinite(v)) sent[k] ??= v;
  }
  const candidates=rows.filter(r=>r.remainingPercent>0 && r.action);
  const preferred=doc.recommendations.heavy[0]?.accountId;
  const next=candidates.filter(r=>wk(r.window) && deadlineOf(r)<=now+86400)
    .sort((a,b)=>Number(b.accountId===preferred)-Number(a.accountId===preferred) || b.remainingPercent-a.remainingPercent)[0] ?? candidates[0];
  const left = m => (m>=1440 ? Math.floor(m/1440)+" 天 " : "") +
    (m>=60 ? Math.floor(m%1440/60)+" 小時 " : "") + m%60+" 分";
  const summary=next ? name(next.accountId).slice(0,14)+" "+(next.latest_by?"最晚 ":"")+when(deadlineOf(next))+" 前\n"+
    windowName(next.window)+" "+next.remainingPercent+"% 可能作廢 · "+next.action : "";
  const noticesView = notices.map(n=>{
    const affected = rows.filter(r=>r.provider===n.provider && r.kind==="announced");
    const level = { backup:"備援來源",primary:"第一手",manual:"手動預告" }[n.level];
    const first=affected.find(r=>r.pending)??affected[0];
    const time = first.pending ? "待確認"+(n.latest?"，原訂"+due(first):"")+
      (first.checked?"，最後確認 "+when(first.checked):"，尚無排程確認") : n.latest ? due(first) : "待確認";
    return { url:n.url, text:labels[n.provider]+" "+time+" · "+level+" · "+affected.map(describe).join("、")+
      (first.pending?"。請等來源確認":"，可能作廢。是否含此帳號未確認")+(n.text ? "。原文 "+n.text : "") };
  });
  const errors = Object.entries(sourceStatus).filter(([,s])=>s!=="ok").map(([p,s])=>labels[p]+" 預告"+s).join(" · ");
  const fixed = rows.filter(r=>r.kind==="scheduled").map(r=>when(r.at)+" · "+describe(r)+" · 倒數 "+left(Math.ceil((r.at-now)/60)));
  const blocked = doc.accounts.filter(a=>a.blockReason).map(a=>{
    const resets = a.windows.filter(w=>w.remainingPercent===0 && w.resetAt>now && ["5h","Wk"].includes(w.label))
      .map(w=>w.label+" "+when(w.resetAt)+" 重置");
    return [name(a.accountId)+" "+a.status,a.blockReason,...resets,"恢復時間不知道"].join(" · ");
  });
  return { alerts, reminded:sent, view:{summary,notices:noticesView,errors,fixed,blocked} };
}
