// T3 scheduled Gate script. No network, process launch, provider access or retries.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const read = path => JSON.parse(readFileSync(path, "utf8"));
const validId = id => typeof id === "string" && /^[a-z0-9][a-z0-9_-]{0,79}$/.test(id);
const present = value => typeof value === "string" && value.trim().length > 0;
const fresh = (time, now, age) => Number.isSafeInteger(time) && time <= now && now - time <= age;
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;
const model = "gpt-6.3-astra high";
const windows = [["5h",5*3600],["Wk",7*86400]];

function approved(job, id, instance, now) {
  if (!validId(id) || job?.id !== id || job.approved !== true || job.readOnly !== true ||
      !present(instance) || job.target?.instance !== instance || job.model !== model ||
      process.argv.length !== 5 || process.argv[4] !== model) return "not-approved";
  if (job.state !== "ready") return "not-ready";
  if (!Number.isSafeInteger(job.from) || !Number.isSafeInteger(job.until) ||
      job.from > now || now >= job.until || job.until - job.from > 8*3600) return "outside-window";
  // A different profile path alone does not prove a different subscription.
  const { target, reserve } = job;
  if (job.independentAccountsVerified !== true || !present(reserve?.instance) ||
      target.instance === reserve.instance || target.id === reserve.id ||
      target.identity === reserve.identity) return "reserve-unverified";
  return null;
}

// gptCount without an instance returns the global count. Count each bound
// instance once, and refuse missing or overlapping attribution.
function consistentLoad(quota,contract) {
  const instances=new Set();
  let sum=0;
  for (const a of quota.accounts) {
    if (a.provider !== "codex") {
      if (a.activeGpt!=null || a.accountId?.startsWith("codex:")) return false;
      continue;
    }
    const profiles=contract.accounts.filter(p=>p.accountId===a.accountId);
    if (profiles.length!==1 || profiles[0].provider!=="codex" ||
        !Number.isSafeInteger(a.activeGpt) || a.activeGpt<0 || a.activeGpt>quota.runningGpt) return false;
    const p=profiles[0], instance=p.bindings?.t3InstanceId;
    if (!present(instance)) {
      if (p.sourceKind!=="native_cli" || a.activeGpt!==quota.runningGpt) return false;
      continue;
    }
    if (instances.has(instance)) return false;
    instances.add(instance);
    sum+=a.activeGpt;
  }
  return sum===quota.runningGpt;
}

function checkAccount(pin, quota, contract, now) {
  if (!present(pin.id) || !pin.id.startsWith("codex:") || !present(pin.identity)) return "identity";
  const rows = quota.accounts.filter(a => a.accountId === pin.id || a.identity === pin.identity);
  const profiles = contract.accounts.filter(a => a.accountId === pin.id || a.bindings?.t3InstanceId === pin.instance);
  const [a] = rows, [p] = profiles;
  if (rows.length !== 1 || profiles.length !== 1 || a.accountId !== pin.id || a.identity !== pin.identity ||
      p.accountId !== pin.id || p.bindings?.t3InstanceId !== pin.instance || p.sourceKind !== "t3" ||
      p.provider !== "codex" || a.provider !== "codex" || !present(p.canonicalId) ||
      contract.accounts.filter(b => b.canonicalId === p.canonicalId).length !== 1) return "identity";
  if (a.activeGpt !== 0) return "busy-or-unknown";
  if (a.status !== "可用" || a.stale !== false || a.blockReason || a.awaitingConfirmation ||
      p.usable !== true || p.stale !== false || p.status !== "ok" || p.error || p.backoffUntil) return "blocked";
  if (p.updatedAt !== a.readAt || !fresh(a.readAt, Math.min(quota.generatedAt, contract.generatedAt), 1200) ||
      !fresh(a.readAt, now, Math.min(quota.maxAgeSeconds, 1200))) return "stale";
  const reserves = [quota.reserve5h, a.weeklyReserve];
  const balances=[];
  for (const [i,[label,span]] of windows.entries()) {
    const matches = a.windows.filter(w => w.label === label);
    const primary = p.windows.filter(w => w.label === label);
    const [w] = matches, [x] = primary;
    if (matches.length !== 1 || primary.length !== 1 || x.isPrimary !== true || w.readAt !== a.readAt ||
        !Number.isSafeInteger(w.resetAt) || w.resetAt <= now || w.resetAt > w.readAt+span || x.resetsAt !== w.resetAt ||
        !percent(w.remainingPercent) || x.remainingPercent !== w.remainingPercent ||
        !percent(x.usedPercent) || Math.abs(x.usedPercent+w.remainingPercent-100)>1e-8 ||
        !percent(reserves[i])) return "window-unknown";
    balances.push(w.remainingPercent-Math.max(50,reserves[i]));
  }
  return balances;
}

function quotaDecision(job, quota, contract, now) {
  if (contract.schemaVersion !== 1 || contract.producer !== "deskcat-web" ||
      !Number.isSafeInteger(quota.maxAgeSeconds) || quota.maxAgeSeconds <= 0 ||
      !fresh(quota.generatedAt, now, 300) || !fresh(contract.generatedAt, now, 300) ||
      Math.abs(quota.generatedAt - contract.generatedAt) > 30) return "snapshot-stale";
  if (!Number.isSafeInteger(quota.runningGpt) || quota.runningGpt < 0 ||
      !Number.isSafeInteger(quota.gptLimit) || quota.runningGpt >= Math.min(2,quota.gptLimit)) return "load";
  const cost = quota.estimatedCost5hWeekly?.heavy;
  if (!Array.isArray(cost) || cost.length !== 2 || !percent(cost[0]) || !percent(cost[1]) ||
      cost[0] < 15 || cost[1] < 5) return "cost-unknown";
  const worker = checkAccount(job.target,quota,contract,now);
  if (typeof worker==="string") return "target-" + worker;
  const spare = checkAccount(job.reserve,quota,contract,now);
  if (typeof spare==="string") return "reserve-" + spare;
  if (!consistentLoad(quota,contract)) return "load";
  for (const pin of [job.target,job.reserve]) {
    const picks=quota.recommendations.heavy.filter(r => r.accountId === pin.id);
    if (picks.length !== 1 || picks[0].model !== job.model || picks[0].extra !== false)
      return "not-recommended";
  }
  for (const [i,[label]] of windows.entries()) {
    if (worker[i]<cost[i]) return "target-low-"+label;
    if (spare[i]<0) return "reserve-low-"+label;
  }
  return null;
}

function runGate(dir, id, instance, now = Math.floor(Date.now()/1000)) {
  const state = join(dir,"night-gate");
  function record(reason) {
    const line = JSON.stringify({at:now, id:validId(id) ? id : null, reason}) + "\n";
    try { appendFileSync(join(state,"decisions.jsonl"),line,{flush:true}); }
    catch { return "log-unavailable"; }
    return reason;
  }
  try {
    mkdirSync(state,{recursive:true});
    let job;
    try { job = read(join(state,"approval.json")); }
    catch { return record("approval-unreadable"); }
    const reject = approved(job,id,instance,now);
    if (reject) return record(reject);
    const reason = quotaDecision(job,read(join(dir,"quota.json")),read(join(dir,"quota_v1.json")),now);
    if (reason) return record(reason);
    // Durable, exclusive and never reclaimed. A crash after this point costs a
    // run but cannot authorize another attempt. A claim is not proof of success.
    try {
      writeFileSync(join(state,"claim-" + id + ".json"),JSON.stringify({id,at:now}),{flag:"wx",flush:true});
    } catch (error) {
      return record(error.code === "EEXIST" ? "already-claimed" : "claim-unavailable");
    }
    return record("allow");
  } catch { return record("data-unreadable"); }
}

process.exitCode = 1;
const root = process.env.APPDATA;
const decision = root && isAbsolute(root)
  ? runGate(join(root,"t3-deskcat"),process.argv[2],process.argv[3]) : "no-appdata";
console.error(decision);
if (decision === "allow") process.exitCode = 0;
