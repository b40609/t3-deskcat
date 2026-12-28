import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "./atomic-write.mjs";

export const backupUrl = "https://gpt-resets.com/api/v1/status";
const geminiUrl = "https://antigravity-resets.com/api/v1/status";
const authors = {codex:["thsottiaux"],antigravity:["_mohansolo","antigravity"]};
const epoch = s => Date.parse(s)/1000;
function original(url,p) {
  const m = typeof url==="string" && /^https:\/\/x\.com\/(\w+)\/status\/(\d{15,22})$/.exec(url);
  return m && authors[p].includes(m[1]) ? BigInt(m[2]).toString() : null;
}

const pacific = new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",hour:"numeric",hourCycle:"h23"});
function offset(t) {
  return (new Date(t*1000).getUTCHours()-Number(pacific.format(t*1000))+24)%24;
}
export function deadline(text, posted) {
  const days = text.toLowerCase().match(/\b(today|tomorrow)\b/g);
  const times = [...text.matchAll(/\b(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\s*(PST|PDT|PT)\b/gi)];
  if (days?.length!==1 || times.length!==1 || !Number.isFinite(posted) ||
      /\b(maybe|might|possibly|rumor)\b|\?/i.test(text)) return null;
  const [,h,m,half,z]=times[0];
  if (+h<1 || +h>12) return null;
  const zone=z.toUpperCase(), fixed={PST:8,PDT:7}[zone];
  const date=Math.floor((posted-(fixed??offset(posted))*3600)/86400)+Number(days[0]==="tomorrow");
  const local=date*86400+(h%12+(/pm/i.test(half)?12:0))*3600+Number(m||0)*60;
  const candidates=(fixed?[fixed]:[7,8]).map(x=>local+x*3600).filter(t=>fixed || t-offset(t)*3600===local);
  return candidates.length===1 && candidates[0]>posted ? candidates[0] : null;
}

const lifetime = 48*3600;
const closed = state => state==="withdrawn" || state==="completed";

function post(provider,url) {
  const id=original(url,provider);
  if (!id) throw Error("invalid announcement URL");
  return {id,source_url:url,posted:Number((BigInt(id)>>22n)+1288834974657n)/1000};
}

function terminal(provider,s,url) {
  const status=s?.status?.toLowerCase();
  if (!url || !["cancelled","canceled","withdrawn","completed"].includes(status)) return null;
  return {...post(provider,url),state:status==="completed"?"completed":"withdrawn"};
}

// Date.parse normalizes impossible calendar dates and accepts local times.
// Only an explicit instant can corroborate the separately parsed post text.
function suppliedTime(s) {
  if (typeof s!=="string" || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)$/.test(s)) return null;
  const date=s.slice(0,10), day=new Date(date+"T00:00:00Z");
  return Number.isFinite(day.valueOf()) && day.toISOString().startsWith(date) ? epoch(s) : null;
}

function announcement(provider,s,url,text,history=false) {
  const end=terminal(provider,s,url);
  if (end || s.reset_type==="banked" || ["expired","confirmed"].includes(s.status) ||
      (!url && !text)) return end;
  if (typeof text!=="string") throw Error("invalid announcement");
  const origin=post(provider,url);
  const parsed=deadline(text,origin.posted);
  if (history && !parsed) return null;
  const supplied=suppliedTime(s.scheduled_for);
  const verified=!history && parsed!==null && parsed===supplied;
  const latest_by=history || verified || s.scheduled_for==null ? parsed : null;
  return {...origin,source_level:"backup",latest_by,text:text.slice(0,500),
    state:verified?"confirmed":"pending",pending:!verified,confidence:verified?"最晚時間":"待確認"};
}

export function fromBackup(data) {
  const s=data?.scheduled_reset;
  const last=data?.latest_reset;
  const url=last?.source?.url??last?.tweet_url;
  // A malformed sibling must not turn a valid closure into a failed poll.
  let scheduled, history, error;
  try {
    if (s) scheduled=announcement("codex",s,s.tweet_url,s.text);
    else if (s!==null && !url) throw Error("missing scheduled_reset");
  } catch (e) { error=e; }
  try {
    if (url) history=scheduled ? terminal("codex",last,url) : announcement("codex",last,url,last.text,true);
  } catch (e) { error=e; }
  if (scheduled && history && scheduled.id!==history.id) return [history,scheduled];
  if (history || scheduled) return history || scheduled;
  if (error) throw error;
  return null;
}
export function fromGemini(data) {
  const s=data?.upcomingReset;
  if (s===null) return null;
  if (!s) throw Error("missing upcomingReset");
  return announcement("antigravity",s,s.url??s.sourceUrl,s.quoteText??s.rawText);
}
async function json(url) {
  const res=await fetch(url,{signal:AbortSignal.timeout(10000),redirect:"error",credentials:"omit"});
  if (!res.ok) throw Error("HTTP "+res.status);
  return res.json();
}
export async function backup(){ return fromBackup((await json(backupUrl)).data); }

// The previous cache kept the full text of just one post per provider.
function recordsOf(feed,provider) {
  const records={...feed?.records};
  const old=feed?.item, id=original(old?.source_url,provider);
  if (id && !closed(records[id]?.state)) records[id]={...old,id,checked:feed.checked,retired:records[id]?.retired};
  return records;
}
export const resetExpiresAt = ({posted,firstSeen=posted,latest_by}) =>
  Math.min((posted??Infinity)+lifetime,firstSeen+lifetime,latest_by??Infinity);
const pending = r => ({...r,state:"pending",pending:true,confidence:"待確認"});

function refreshed(provider,previous,result,now) {
  const records=recordsOf(previous,provider);
  for (const [id,r] of Object.entries(records)) {
    if (r.posted+lifetime<=now) delete records[id];
    else if (!closed(r.state)) records[id]=pending(r);
  }
  for (const item of [result].flat()) {
    if (!item || item.posted>now+lifetime || item.posted+lifetime<=now) continue;
    const id=original(item.source_url,provider), old=records[id];
    if (!id || closed(old?.state)) continue;
    if (closed(item.state)) {
      records[id]=item;
      continue;
    }
    const firstSeen=old?.firstSeen??now, retired=old?.retired??[];
    if (old && (resetExpiresAt(old)<=now || retired.includes(item.latest_by))) continue;
    const confirmed=item.state==="confirmed" && item.posted<=firstSeen && item.latest_by>now;
    if (!confirmed && old?.source_url) continue;
    if (old?.latest_by && old.latest_by!==item.latest_by) retired.push(old.latest_by);
    records[id]={...(confirmed?item:pending(item)),firstSeen,retired,checked:confirmed?now:null};
  }
  return {next:now+1200,records};
}

export class ResetSources {
  constructor(path,read={codex:backup,antigravity:async()=>fromGemini(await json(geminiUrl))}) {
    this.path=path;
    this.read=read;
    this.cache={};
    try { if(path) this.cache=JSON.parse(readFileSync(path,"utf8")).feeds??{}; } catch {}
  }
  async refresh(providers,now) {
    if(this.busy) return;
    const due=Object.keys(authors).filter(p=>providers.has(p) && !(this.cache[p]?.next>now));
    if(!due.length) return;
    this.busy=true;
    try {
      await Promise.all(due.map(async p=>{
        try { this.cache[p]=refreshed(p,this.cache[p],await this.read[p](),now); }
        catch {
          const failures=Math.min(5,(this.cache[p]?.failures||0)+1);
          this.cache[p]={...this.cache[p],next:now+Math.min(21600,1200*2**failures),failures};
        }
      }));
      if(this.path) writeFileAtomicSync(this.path,JSON.stringify({feeds:this.cache}));
    } finally {this.busy=false;}
  }
  view(now) {
    const out={};
    for(const p of Object.keys(authors)){
      const s=this.cache[p];
      const items=Object.values(recordsOf(s,p))
        .filter(r=>original(r.source_url,p) && !closed(r.state) && resetExpiresAt(r)>now)
        .map(r=>r.state==="confirmed" && r.posted<=now ? r : pending(r))
        .sort((a,b)=>b.posted-a.posted);
      const item=items[0]??null;
      out[p]={status:!s?"查詢中":s.failures||s.next<now?"讀不到":item?.pending?"待確認":"ok",
        checked:item?.checked,item,items};
    }
    return out;
  }
}
